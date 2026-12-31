import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';
import express from 'express';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { z } from 'zod';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';
import { extractPayload, IndmoneyMcpSource } from '../src/mcp/indmoneySource.js';
import { AuthorizationRequiredError } from '../src/mcp/types.js';
import { OWNER_ID } from '../src/repositories/types.js';
import { MemoryRepository } from '../src/repositories/memoryRepository.js';

/** The owner's connection: the only one INDMONEY_ACCESS_TOKEN applies to. */
function ownerSource(config: ReturnType<typeof loadConfig>) {
  const repo = new MemoryRepository();
  return new IndmoneyMcpSource(config, repo, repo.forUser(OWNER_ID), { useAccessToken: true });
}

/** A local stand-in MCP server (NOT INDmoney) to exercise the real MCP client code path. */
let server: Server;
let url: string;
const calls: string[] = [];
let rateLimitNext = 0;

const ENUM = ['IND_STOCK', 'MF', 'US_STOCK', 'RE'] as const;

/** Mirrors INDmoney's contract: per-asset-type holdings, JSON wrapped in structuredContent.result. */
function buildMcp() {
  const mcp = new McpServer({ name: 'fake', version: '0' });
  const wrapped = (data: unknown) => ({
    content: [{ type: 'text' as const, text: JSON.stringify(data) }],
    structuredContent: { result: JSON.stringify(data) },
  });
  mcp.tool('networth_holdings', 'holdings', { asset_type: z.enum(ENUM) }, async ({ asset_type }) => {
    calls.push(`networth_holdings:${asset_type}`);
    if (rateLimitNext > 0) {
      rateLimitNext--;
      return wrapped({ error: 'rate_limit_exceeded', message: 'Rate limit exceeded', retry_after_seconds: 0 });
    }
    const rows = asset_type === 'MF' ? [{ investment: 'Fund A', total_units: 1, invested_amount: 100, market_value: 150 }] : [];
    return wrapped({ holdings: rows, asset_summary: {} });
  });
  mcp.tool('networth_snapshot', 'snapshot', async () => {
    calls.push('networth_snapshot');
    return wrapped({ total_networth: 150, total_current_value: 150, investments: [{ asset_type: 'MF' }, { asset_type: 'STOCK' }, { asset_type: 'GOLD' }] });
  });
  mcp.tool('get_mf_by_category', 'market data', { category: z.string() }, async () => {
    calls.push('get_mf_by_category');
    return { content: [] };
  });
  return mcp;
}

beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.post('/mcp', async (req, res) => {
    if (req.headers.authorization !== 'Bearer good-token') {
      res.status(401).set('WWW-Authenticate', 'Bearer error="invalid_token"').json({ error: 'invalid_token' });
      return;
    }
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    const mcp = buildMcp();
    res.on('close', () => {
      transport.close();
      mcp.close();
    });
    await mcp.connect(transport);
    await transport.handleRequest(req, res, req.body);
  });
  await new Promise<void>((resolve) => {
    server = app.listen(0, resolve);
  });
  url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/mcp`;
});

afterAll(() => new Promise<void>((resolve) => server.close(() => resolve())));

const cfg = (token: string) =>
  loadConfig({ INDMONEY_MODE: 'live', INDMONEY_MCP_URL: url, INDMONEY_ACCESS_TOKEN: token } as NodeJS.ProcessEnv);

describe('IndmoneyMcpSource against a local MCP server', () => {
  it('discovers tools and calls holdings once per asset type held, never other tools', async () => {
    calls.length = 0;
    const source = ownerSource(cfg('good-token'));
    const result = await source.fetchPortfolio();
    expect(result.tools.map((t) => t.name).sort()).toEqual(['get_mf_by_category', 'networth_holdings', 'networth_snapshot']);
    expect(result.tools.find((t) => t.name === 'get_mf_by_category')?.usedForSync).toBe(false);
    expect(calls.sort()).toEqual(['networth_holdings:IND_STOCK', 'networth_holdings:MF', 'networth_snapshot']);
    const mf = result.calls.find((c) => c.args.asset_type === 'MF');
    expect(mf?.assetType).toBe('Mutual Funds');
    expect(mf?.payload).toEqual({ holdings: [{ investment: 'Fund A', total_units: 1, invested_amount: 100, market_value: 150 }], asset_summary: {} });
    expect(result.calls.find((c) => c.role === 'snapshot')?.payload).toMatchObject({ total_networth: 150 });
    expect(result.warnings).toEqual([]);
  });

  it('retries rate-limited calls and reports persistent errors', async () => {
    calls.length = 0;
    rateLimitNext = 1;
    const source = ownerSource(cfg('good-token'));
    const ok = await source.fetchPortfolio();
    expect(ok.calls.find((c) => c.args.asset_type === 'MF')?.error ?? null).toBeNull();
    expect(calls.filter((c) => c.startsWith('networth_holdings')).length).toBe(3); // MF, IND_STOCK + one retry

    rateLimitNext = 10;
    const bad = await source.fetchPortfolio();
    rateLimitNext = 0;
    expect(bad.calls.filter((c) => c.role === 'holdings').every((c) => c.error === 'Rate limit exceeded')).toBe(true);
    expect(bad.warnings.some((w) => w.includes('returned an error: Rate limit exceeded'))).toBe(true);
  });

  it('maps a 401 to AuthorizationRequiredError', async () => {
    const source = ownerSource(cfg('bad-token'));
    await expect(source.listTools()).rejects.toBeInstanceOf(AuthorizationRequiredError);
  });

  it('reports not configured without a key or token', async () => {
    const source = ownerSource(loadConfig({ INDMONEY_MCP_URL: url } as NodeJS.ProcessEnv));
    expect(source.authMethod()).toBe('not_configured');
    await expect(source.listTools()).rejects.toThrow(/not configured/);
  });
});

describe('extractPayload', () => {
  it('prefers structuredContent, parses JSON text, flags errors', () => {
    expect(extractPayload({ structuredContent: { a: 1 }, content: [] }).payload).toEqual({ a: 1 });
    expect(extractPayload({ structuredContent: { result: '{"x":[1]}' }, content: [] }).payload).toEqual({ x: [1] });
    expect(extractPayload({ content: [{ type: 'text', text: '{"b":2}' }] }).payload).toEqual({ b: 2 });
    expect(extractPayload({ content: [{ type: 'text', text: 'plain' }] }).payload).toEqual({ text: 'plain' });
    expect(extractPayload({ isError: true, content: [{ type: 'text', text: 'boom' }] })).toEqual({ payload: null, error: 'boom' });
  });
});
