import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { auth, UnauthorizedError } from '@modelcontextprotocol/sdk/client/auth.js';
import type { Config } from '../config.js';
import { logger } from '../logger.js';
import type { SecretStore, ToolInfo } from '../repositories/types.js';
import { SecretBox } from '../security/crypto.js';
import { heldAssetTypes, INDMONEY_ASSET_LABELS, SNAPSHOT_TO_HOLDINGS_CODE } from '../domain/normalize.js';
import { OAUTH_KEYS, PersistentOAuthProvider } from './oauthProvider.js';
import {
  AuthorizationRequiredError,
  NotConfiguredError,
  type AuthMethod,
  type PortfolioFetch,
  type PortfolioSource,
  type ToolCallResult,
} from './types.js';

/**
 * Read-only portfolio tools on INDmoney's MCP server, verified against https://www.indmoney.com/mcp.
 * Older community clients reference `holdings` / `get_user_networth_v2`, so those are accepted as
 * fallbacks if the server exposes them instead. No other tool is ever called.
 */
export const SYNC_TOOLS = {
  holdings: ['networth_holdings', 'holdings'],
  snapshot: ['networth_snapshot', 'get_user_networth_v2'],
} as const;

const ALL_SYNC_TOOL_NAMES = new Set<string>(Object.values(SYNC_TOOLS).flat());

interface McpTool {
  name: string;
  description?: string;
  inputSchema?: { required?: string[]; properties?: Record<string, unknown> };
  annotations?: { readOnlyHint?: boolean };
}

/** INDmoney wraps its JSON in a string, e.g. { "result": "{\"total_networth\": ...}" }. */
export function unwrapJsonStrings(v: unknown, depth = 0): unknown {
  if (depth > 3) return v;
  if (typeof v === 'string') {
    const t = v.trim();
    if (t.startsWith('{') || t.startsWith('[')) {
      try {
        return unwrapJsonStrings(JSON.parse(t), depth + 1);
      } catch {
        return v;
      }
    }
    return v;
  }
  if (v && typeof v === 'object' && !Array.isArray(v)) {
    const entries = Object.entries(v);
    if (entries.length === 1 && entries[0][0] === 'result') return unwrapJsonStrings(entries[0][1], depth + 1);
  }
  return v;
}

/** Pull JSON out of a CallToolResult: structuredContent first, then JSON text blocks. */
export function extractPayload(result: { content?: unknown; structuredContent?: unknown; isError?: unknown }): {
  payload: unknown;
  error: string | null;
} {
  const content = Array.isArray(result.content) ? (result.content as { type: string; text?: string }[]) : [];
  const texts = content.filter((c) => c.type === 'text' && typeof c.text === 'string').map((c) => c.text!);
  if (result.isError) return { payload: null, error: texts.join(' ').slice(0, 500) || 'Tool returned an error' };
  if (result.structuredContent !== undefined) return { payload: unwrapJsonStrings(result.structuredContent), error: null };
  const parsed = texts.map((t) => {
    try {
      return unwrapJsonStrings(JSON.parse(t));
    } catch {
      return { text: t };
    }
  });
  return { payload: parsed.length === 1 ? parsed[0] : parsed, error: null };
}

/**
 * One person's INDmoney connection. `userStore` holds their own sign-in; `appStore` holds the app's registration with
 * INDmoney, shared by everyone. INDMONEY_ACCESS_TOKEN is the owner's personal token, so it is used only when
 * `useAccessToken` is set (the owner's connection): anyone else signs in with their own INDmoney account.
 */
export class IndmoneyMcpSource implements PortfolioSource {
  readonly dataSource = 'indmoney' as const;
  readonly serverUrl: string;
  private readonly box: SecretBox | null;
  private readonly accessToken: string | undefined;

  constructor(
    private readonly config: Config,
    private readonly appStore: SecretStore,
    private readonly userStore: SecretStore,
    options: { useAccessToken: boolean },
  ) {
    this.serverUrl = config.INDMONEY_MCP_URL;
    this.box = config.TOKEN_ENCRYPTION_KEY ? new SecretBox(config.TOKEN_ENCRYPTION_KEY) : null;
    this.accessToken = options.useAccessToken ? config.INDMONEY_ACCESS_TOKEN : undefined;
  }

  authMethod(): AuthMethod {
    if (this.accessToken) return 'static_token';
    return this.box ? 'oauth' : 'not_configured';
  }

  private provider(): PersistentOAuthProvider {
    if (!this.box) {
      throw new NotConfiguredError('TOKEN_ENCRYPTION_KEY is not set. Add it to backend/.env to enable INDmoney sign-in.');
    }
    const callback = new URL('/api/connections/indmoney/callback', this.config.BACKEND_URL).toString();
    return new PersistentOAuthProvider(this.userStore, this.appStore, this.box, callback, this.config.INDMONEY_SCOPES);
  }

  async isAuthorized() {
    if (this.accessToken) return true;
    if (!this.box) return false;
    return (await this.provider().tokens()) !== undefined;
  }

  async startAuthorization() {
    if (this.accessToken) return { authorized: true as const };
    const provider = this.provider();
    const result = await auth(provider, { serverUrl: this.serverUrl, scope: this.config.INDMONEY_SCOPES });
    if (result === 'AUTHORIZED') return { authorized: true as const };
    if (!provider.pendingAuthorizationUrl) throw new Error('INDmoney did not return an authorization URL');
    return { authorized: false as const, authorizationUrl: provider.pendingAuthorizationUrl.toString() };
  }

  async completeAuthorization(code: string, state: string | undefined) {
    const provider = this.provider();
    const expected = await provider.expectedState();
    if (!expected || state !== expected) throw new Error('OAuth state mismatch; start the INDmoney sign-in again.');
    const result = await auth(provider, {
      serverUrl: this.serverUrl,
      authorizationCode: code,
      scope: this.config.INDMONEY_SCOPES,
    });
    await this.userStore.deleteSecrets([OAUTH_KEYS.state, OAUTH_KEYS.verifier]);
    if (result !== 'AUTHORIZED') throw new Error('INDmoney did not issue a token');
    logger.info('INDmoney authorization completed');
  }

  async disconnect() {
    if (this.box) await this.provider().invalidateCredentials('all');
  }

  private async withClient<T>(fn: (client: Client) => Promise<T>): Promise<T> {
    const method = this.authMethod();
    if (method === 'not_configured') {
      throw new NotConfiguredError('INDmoney MCP is not configured. Set TOKEN_ENCRYPTION_KEY or INDMONEY_ACCESS_TOKEN.');
    }
    if (method === 'oauth' && !(await this.isAuthorized())) throw new AuthorizationRequiredError();

    const transport = new StreamableHTTPClientTransport(
      new URL(this.serverUrl),
      method === 'static_token'
        ? { requestInit: { headers: { Authorization: `Bearer ${this.accessToken}` } } }
        : { authProvider: this.provider() },
    );
    const client = new Client({ name: 'personal-finance-dashboard', version: '1.0.0' });
    try {
      await client.connect(transport);
      return await fn(client);
    } catch (err) {
      if (err instanceof UnauthorizedError || /401|unauthori[sz]ed|invalid_token/i.test(String(err))) {
        throw new AuthorizationRequiredError(
          method === 'static_token'
            ? 'INDmoney rejected INDMONEY_ACCESS_TOKEN (401). Replace it or remove it to use the OAuth sign-in.'
            : 'INDmoney session expired or was revoked. Reconnect on the Data Connections page.',
        );
      }
      throw err;
    } finally {
      await client.close().catch(() => undefined);
    }
  }

  private toToolInfo(t: McpTool): ToolInfo {
    return {
      name: t.name,
      description: t.description ?? null,
      inputSchema: t.inputSchema ?? null,
      usedForSync: ALL_SYNC_TOOL_NAMES.has(t.name),
    };
  }

  /**
   * INDmoney reports some failures (notably rate limits: 30 cost units/min per tool, 2 per call) as a
   * normal result whose body is { error, message, retry_after_seconds }. Treat those as errors and
   * retry rate limits after the delay the server asks for.
   */
  private async callWithRetry(client: Client, name: string, args: Record<string, unknown>, attempts = 3) {
    for (let attempt = 1; ; attempt++) {
      const raw = await client.callTool({ name, arguments: args });
      const out = extractPayload(raw as Parameters<typeof extractPayload>[0]);
      const body = out.payload as { error?: unknown; message?: unknown; retry_after_seconds?: unknown } | null;
      const bodyError = body && typeof body === 'object' && !Array.isArray(body) && typeof body.error === 'string' ? body : null;
      if (!bodyError) return out;
      const message = typeof bodyError.message === 'string' ? bodyError.message : String(bodyError.error);
      const wait = Number(bodyError.retry_after_seconds);
      if (bodyError.error === 'rate_limit_exceeded' && attempt < attempts && Number.isFinite(wait)) {
        logger.info('INDmoney rate limit; retrying', { tool: name, waitSeconds: Math.min(wait, 30) });
        await new Promise((r) => setTimeout(r, Math.min(wait, 30) * 1000 + 250));
        continue;
      }
      return { payload: null, error: message };
    }
  }

  /** Developer helper used by scripts/probe.ts. Not exposed over HTTP. */
  async callToolForProbe(name: string, args: Record<string, unknown>) {
    return this.withClient(async (client) => extractPayload((await client.callTool({ name, arguments: args })) as Parameters<typeof extractPayload>[0]));
  }

  async listTools() {
    return this.withClient(async (client) => (await client.listTools()).tools.map((t) => this.toToolInfo(t as McpTool)));
  }

  async fetchPortfolio(): Promise<PortfolioFetch> {
    return this.withClient(async (client) => {
      const listed = (await client.listTools()).tools as McpTool[];
      const tools = listed.map((t) => this.toToolInfo(t));
      const warnings: string[] = [];
      const calls: ToolCallResult[] = [];

      const find = (role: keyof typeof SYNC_TOOLS) => {
        const tool = SYNC_TOOLS[role].map((n) => listed.find((t) => t.name === n)).find(Boolean);
        if (!tool) warnings.push(`INDmoney MCP exposes no ${role} tool (looked for: ${SYNC_TOOLS[role].join(', ')}).`);
        else if (tool.annotations?.readOnlyHint === false) {
          warnings.push(`Skipped ${tool.name}: the server does not mark it read-only.`);
          return undefined;
        }
        return tool;
      };

      const call = async (tool: McpTool, role: ToolCallResult['role'], args: Record<string, unknown>, assetType?: string) => {
        try {
          const { payload, error } = await this.callWithRetry(client, tool.name, args);
          if (error) warnings.push(`${tool.name}${assetType ? ` (${assetType})` : ''} returned an error: ${error}`);
          const r: ToolCallResult = { tool: tool.name, role, args, assetType, payload, error };
          calls.push(r);
          return r;
        } catch (err) {
          const message = err instanceof Error ? err.message : String(err);
          warnings.push(`${tool.name}${assetType ? ` (${assetType})` : ''} failed: ${message}`);
          calls.push({ tool: tool.name, role, args, assetType, payload: null, error: message });
          return null;
        }
      };

      // 1. Snapshot first: it also tells us which asset types the user holds.
      const snapshotTool = find('snapshot');
      let snapshotPayload: unknown = null;
      if (snapshotTool) {
        const args = { ...(this.config.toolArgs[snapshotTool.name] ?? {}) };
        const missing = (snapshotTool.inputSchema?.required ?? []).filter((k) => !(k in args));
        if (missing.length) warnings.push(`Skipped ${snapshotTool.name}: it requires ${missing.join(', ')}.`);
        else snapshotPayload = (await call(snapshotTool, 'snapshot', args))?.payload ?? null;
      }

      // 2. Holdings. networth_holdings returns ONE asset type per call (required enum `asset_type`),
      //    so it is called once per asset type the snapshot reports, or for every enum value as a fallback.
      const holdingsTool = find('holdings');
      if (holdingsTool) {
        const base = { ...(this.config.toolArgs[holdingsTool.name] ?? {}) };
        const required = holdingsTool.inputSchema?.required ?? [];
        const enumTypes = (holdingsTool.inputSchema?.properties?.asset_type as { enum?: string[] } | undefined)?.enum;
        const perType = required.includes('asset_type') && !('asset_type' in base);
        const missing = required.filter((k) => !(k in base) && !(k === 'asset_type' && enumTypes?.length));

        if (missing.length) {
          warnings.push(`Skipped ${holdingsTool.name}: it requires ${missing.join(', ')}. Set them in INDMONEY_TOOL_ARGS.`);
        } else if (!perType) {
          await call(holdingsTool, 'holdings', base);
        } else {
          const snapshotCodes = heldAssetTypes(snapshotPayload);
          const held = [...new Set(snapshotCodes.map((c) => SNAPSHOT_TO_HOLDINGS_CODE[c] ?? c))].filter((t) => enumTypes!.includes(t));
          const types = held.length ? held : enumTypes!;
          // Sequential: INDmoney rate-limits this tool per minute (see callWithRetry).
          for (const code of types) {
            const label = INDMONEY_ASSET_LABELS[code] ?? code;
            const r = await call(holdingsTool, 'holdings', { ...base, asset_type: code }, label);
            const p = r?.payload as Record<string, unknown> | null;
            if (p && typeof p.data_note === 'string') warnings.push(`${label}: ${p.data_note}`);
            if (p && Array.isArray(p.derivative_positions) && p.derivative_positions.length) {
              warnings.push(`${label}: ${p.derivative_positions.length} F&O position(s) are not included in holdings.`);
            }
          }
        }
      }
      return { tools, calls, warnings };
    });
  }
}
