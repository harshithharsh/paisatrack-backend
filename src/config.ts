import 'dotenv/config';
import { z } from 'zod';

const emptyToUndefined = (v: unknown) => (v === '' ? undefined : v);

const schema = z.object({
  PORT: z.coerce.number().default(4000),
  /** Network address to listen on. 127.0.0.1 = only this computer; the API has no login, so keep it local. */
  HOST: z.string().default('127.0.0.1'),
  FRONTEND_URL: z.string().url().default('http://localhost:5173'),
  BACKEND_URL: z.string().url().default('http://localhost:4000'),
  DATABASE_URL: z.string().default('postgres://localhost:5432/finance_dashboard'),
  INDMONEY_MODE: z.enum(['live', 'mock']).default('live'),
  INDMONEY_MCP_URL: z.string().url().default('https://mcp.indmoney.com/mcp'),
  INDMONEY_SCOPES: z.string().default('portfolio:read'),
  TOKEN_ENCRYPTION_KEY: z.preprocess(emptyToUndefined, z.string().optional()),
  INDMONEY_ACCESS_TOKEN: z.preprocess(emptyToUndefined, z.string().optional()),
  /** Upstox analytics token (read-only, 1 year). Portfolio calls need your static IP whitelisted at Upstox. */
  UPSTOX_ANALYTICS_TOKEN: z.preprocess(emptyToUndefined, z.string().optional()),
  UPSTOX_API_BASE: z.string().url().default('https://api.upstox.com'),
  INDMONEY_TOOL_ARGS: z.preprocess(emptyToUndefined, z.string().optional()),
  DEFAULT_CURRENCY: z.string().default('INR'),
  STORE_RAW_PAYLOADS: z
    .preprocess(emptyToUndefined, z.enum(['true', 'false']).default('true'))
    .transform((v) => v === 'true'),
  LOG_LEVEL: z.enum(['debug', 'info', 'warn', 'error']).default('info'),
  /** Refresh automatically once the last sync is this many hours old (0 turns it off). */
  AUTO_REFRESH_HOURS: z.coerce.number().min(0).max(24 * 30).default(24),
  /** People sign up with this code. Unset = sign-up is closed. */
  INVITE_CODE: z.preprocess(emptyToUndefined, z.string().min(8, 'INVITE_CODE must be at least 8 characters').optional()),
  /** Email for the owner's account, applied once if that account has none (it was created before accounts had emails). */
  OWNER_EMAIL: z.preprocess(emptyToUndefined, z.string().email().optional()),
  /** Google OAuth client IDs (iOS and web), comma-separated. Unset = Google sign-in is off. Public identifiers, not secrets. */
  GOOGLE_CLIENT_IDS: z.preprocess(emptyToUndefined, z.string().optional()),
  /**
   * Bank alerts from Gmail: a Google OAuth "Web application" client whose redirect URI is
   * BACKEND_URL/api/alerts/gmail/callback, with the Gmail API turned on. Unset = reading alerts is off.
   * Also needs TOKEN_ENCRYPTION_KEY, which encrypts each person's Gmail token. The secret is a secret: keep it in .env.
   */
  GMAIL_CLIENT_ID: z.preprocess(emptyToUndefined, z.string().optional()),
  GMAIL_CLIENT_SECRET: z.preprocess(emptyToUndefined, z.string().optional()),
  /**
   * Which proxies in front of the API to believe about the visitor's address (X-Forwarded-For), so sign-in lockouts
   * apply per person. `loopback` (default) = a proxy on this machine, such as nginx. A number = that many proxies in
   * front of the API, e.g. `2` for a CDN plus the host's own proxy. Or a comma-separated list of proxy addresses or
   * subnets. Too low and everyone shares one lockout; too high and a visitor can fake their address.
   */
  TRUST_PROXY: z
    .preprocess(emptyToUndefined, z.string().default('loopback'))
    .transform((v) => v.trim())
    .refine((v) => v !== 'true', 'TRUST_PROXY=true would let any visitor fake their address: give the number of proxies instead')
    .transform((v): number | string | false => (v === 'false' ? false : /^\d+$/.test(v) ? Number(v) : v))
    .refine((v) => typeof v !== 'number' || v <= 10, 'TRUST_PROXY must be a number of proxies from 0 to 10'),
  /** true = anyone can create an account, no invite code. Each account still sees only its own data. */
  OPEN_SIGNUP: z.preprocess(emptyToUndefined, z.enum(['true', 'false']).default('false')).transform((v) => v === 'true'),
  /** Minutes without use after which a sign-in ends (web and phone). */
  SESSION_IDLE_MINUTES: z.preprocess(emptyToUndefined, z.coerce.number().int().min(5).max(10_080).default(60)),
});

export type Config = z.infer<typeof schema> & { toolArgs: Record<string, Record<string, unknown>> };

export function loadConfig(env: NodeJS.ProcessEnv = process.env): Config {
  const parsed = schema.parse(env);
  let toolArgs: Record<string, Record<string, unknown>> = {};
  if (parsed.INDMONEY_TOOL_ARGS) {
    try {
      toolArgs = JSON.parse(parsed.INDMONEY_TOOL_ARGS);
    } catch {
      throw new Error('INDMONEY_TOOL_ARGS must be valid JSON');
    }
  }
  return { ...parsed, toolArgs };
}

/** Configuration problems that block live INDmoney access, shown on the Data Connections page. */
export function missingLiveConfig(config: Config): string[] {
  if (config.INDMONEY_MODE !== 'live') return [];
  const missing: string[] = [];
  if (!config.INDMONEY_ACCESS_TOKEN && !config.TOKEN_ENCRYPTION_KEY) {
    missing.push('TOKEN_ENCRYPTION_KEY (needed to store OAuth tokens), or INDMONEY_ACCESS_TOKEN');
  }
  return missing;
}
