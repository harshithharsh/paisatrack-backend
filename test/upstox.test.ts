import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { MockSource } from '../src/mcp/mockSource.js';
import type { PortfolioFetch } from '../src/mcp/types.js';
import { MemoryRepository } from '../src/repositories/memoryRepository.js';
import { tokenExpiry, UpstoxClient, type UpstoxHolding } from '../src/upstox/client.js';
import { upstoxToHoldings } from '../src/upstox/normalize.js';

/** A fake JWT with only an exp claim (not a real token). */
const fakeToken = (exp: number) =>
  ['x', Buffer.from(JSON.stringify({ exp })).toString('base64url'), 'sig'].join('.');
const TOKEN = fakeToken(1824415200);

const rows: UpstoxHolding[] = [
  { isin: 'INE053F01010', company_name: 'INDIAN RAILWAY FIN CORP L', trading_symbol: 'IRFC', exchange: 'NSE',
    quantity: 28, average_price: 120.5, last_price: 74.45, close_price: 77, pnl: -1289.4 },
  { isin: 'INE002A01018', company_name: 'RELIANCE INDUSTRIES', trading_symbol: 'RELIANCE', exchange: 'NSE',
    quantity: 2, average_price: 0, last_price: 1400, close_price: 1390 },
  { isin: 'INE000000000', company_name: 'SOLD OUT LTD', trading_symbol: 'SOLD', quantity: 0, average_price: 10, last_price: 12 },
];

const okFetch = (data: unknown = rows, status = 200) =>
  vi.fn(async () => new Response(JSON.stringify(status === 200 ? { status: 'success', data } : { status: 'error', errors: [{ errorCode: 'UDAPI100050', message: 'Invalid token used to access API' }] }), { status }));

describe('tokenExpiry', () => {
  it('reads exp from the JWT payload without verifying it', () => {
    expect(tokenExpiry(TOKEN)).toBe(new Date(1824415200 * 1000).toISOString());
    expect(tokenExpiry('not-a-jwt')).toBeNull();
    expect(tokenExpiry(undefined)).toBeNull();
  });
});

describe('UpstoxClient', () => {
  it('only issues a GET to long-term holdings with the bearer token', async () => {
    const f = okFetch();
    const out = await new UpstoxClient(TOKEN, 'https://api.upstox.com', f as unknown as typeof fetch).longTermHoldings();
    expect(out).toHaveLength(3);
    const [url, init] = f.mock.calls[0] as unknown as [URL, RequestInit];
    expect(String(url)).toBe('https://api.upstox.com/v2/portfolio/long-term-holdings');
    expect(init.method).toBe('GET');
    // always over IPv4, so the request comes from the whitelisted IPv4 address
    expect((init as { dispatcher?: unknown }).dispatcher).toBeDefined();
    expect((init.headers as Record<string, string>).Authorization).toBe(`Bearer ${TOKEN}`);
  });

  it('explains 401 (bad token) and 403 (static IP) clearly', async () => {
    await expect(new UpstoxClient(TOKEN, undefined, okFetch(null, 401) as unknown as typeof fetch).longTermHoldings())
      .rejects.toMatchObject({ kind: 'unauthorized', message: expect.stringMatching(/revoked or expired/) });
    await expect(new UpstoxClient(TOKEN, undefined, okFetch(null, 403) as unknown as typeof fetch).longTermHoldings())
      .rejects.toMatchObject({ kind: 'forbidden', message: expect.stringMatching(/static IP/) });
    // Upstox reports the IP block as 401 + UDAPI1221; it must read as an IP problem, not a bad token
    const ipBlock = vi.fn(async () => new Response(JSON.stringify({ status: 'error', errors: [{ errorCode: 'UDAPI1221', message: 'The API you are trying to access is permitted only when requested from the static IP configured in your account.' }] }), { status: 401 }));
    await expect(new UpstoxClient(TOKEN, undefined, ipBlock as unknown as typeof fetch).longTermHoldings())
      .rejects.toMatchObject({ kind: 'forbidden', message: expect.stringMatching(/came from a different IP/) });
    const down = vi.fn(async () => { throw new Error('ECONNREFUSED'); });
    await expect(new UpstoxClient(TOKEN, undefined, down as unknown as typeof fetch).longTermHoldings())
      .rejects.toMatchObject({ kind: 'upstream' });
    await expect(new UpstoxClient(undefined).longTermHoldings()).rejects.toMatchObject({ kind: 'not_configured' });
  });
});

describe('upstoxToHoldings', () => {
  it('uses average price × quantity as cost and skips empty positions', () => {
    const h = upstoxToHoldings(rows);
    expect(h).toHaveLength(2);
    expect(h[0]).toMatchObject({
      assetName: 'INDIAN RAILWAY FIN CORP L', symbol: 'IRFC', broker: 'Upstox', source: 'upstox', assetType: 'Indian Stocks',
      quantity: 28, investedAmount: 3374, currentValue: 2084.6, profitLoss: -1289.4, dayChange: -71.4,
    });
    expect(h[0].returnPct).toBeCloseTo(-38.22, 2);
    // average_price 0 = no cost known
    expect(h[1]).toMatchObject({ symbol: 'RELIANCE', investedAmount: null, profitLoss: null, currentValue: 2800 });
  });
});

/** INDmoney mock that includes rows at Upstox, as INDmoney reports them (cost = value). */
class SourceWithUpstoxRows extends MockSource {
  async fetchPortfolio(): Promise<PortfolioFetch> {
    const base = await super.fetchPortfolio();
    const holdings = { holdings: [
      { name: 'Indian Railway Finance Corporation Ltd', asset_class: 'Indian Stocks', units: 28, invested_amount: 2084.6, current_value: 2084.6, broker: 'Upstox' },
      { name: 'Own Stock', asset_class: 'Indian Stocks', units: 1, invested_amount: 100, current_value: 150, broker: 'INDmoney' },
    ] };
    return { ...base, calls: base.calls.map((c) => (c.role === 'holdings' ? { ...c, payload: holdings } : c)) };
  }
}

const app = (upstox: UpstoxClient) =>
  createApp(loadConfig({ INDMONEY_MODE: 'mock' } as NodeJS.ProcessEnv), new MemoryRepository(), new SourceWithUpstoxRows(), { upstox }).app;

describe('sync with Upstox', () => {
  it('replaces INDmoney Upstox rows with Upstox data that has real cost', async () => {
    const a = app(new UpstoxClient(TOKEN, undefined, okFetch() as unknown as typeof fetch));
    const r = await request(a).post('/api/sync/refresh');
    expect(r.body.sync.warnings).toContain('Upstox: 2 holding(s) loaded with average cost, replacing 1 INDmoney row(s).');
    const holdings = (await request(a).get('/api/portfolio/holdings')).body.holdings;
    const upstoxRows = holdings.filter((h: { broker: string }) => h.broker === 'Upstox');
    expect(upstoxRows.map((h: { source: string }) => h.source)).toEqual(['upstox', 'upstox']);
    expect(holdings.some((h: { assetName: string }) => h.assetName === 'Indian Railway Finance Corporation Ltd')).toBe(false);
    expect(holdings.find((h: { symbol: string }) => h.symbol === 'IRFC')).toMatchObject({ investedAmount: 3374, profitLoss: -1289.4 });
    expect(holdings.some((h: { assetName: string }) => h.assetName === 'Own Stock')).toBe(true);

    const status = (await request(a).get('/api/connections/upstox')).body;
    expect(status).toMatchObject({ configured: true, status: 'connected', lastSync: { status: 'ok', holdings: 2, replaced: 1 } });
    expect(JSON.stringify(status)).not.toContain(TOKEN);
  });

  it('keeps the INDmoney rows and says why when Upstox refuses the request', async () => {
    const a = app(new UpstoxClient(TOKEN, undefined, okFetch(null, 403) as unknown as typeof fetch));
    const r = await request(a).post('/api/sync/refresh');
    expect(r.body.ok).toBe(true);
    expect(r.body.sync.warnings.some((w: string) => /^Upstox: .*static IP.*shown instead/.test(w))).toBe(true);
    const holdings = (await request(a).get('/api/portfolio/holdings')).body.holdings;
    expect(holdings.some((h: { assetName: string }) => h.assetName === 'Indian Railway Finance Corporation Ltd')).toBe(true);
    expect((await request(a).get('/api/connections/upstox')).body).toMatchObject({ status: 'error', lastSync: { status: 'error' } });
    const test = await request(a).post('/api/connections/upstox/test');
    expect(test.status).toBe(403);
    expect(test.body.error.code).toBe('forbidden');
  });

  it('reports not configured without a token', async () => {
    const a = app(new UpstoxClient(undefined));
    expect((await request(a).get('/api/connections/upstox')).body).toMatchObject({ configured: false, status: 'not_configured', tokenExpiresAt: null });
    expect((await request(a).post('/api/connections/upstox/test')).status).toBe(400);
  });
});
