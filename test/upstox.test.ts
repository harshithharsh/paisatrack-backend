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

describe('nameScore', () => {
  it('matches Upstox short names to INDmoney full names', async () => {
    const { nameScore } = await import('../src/upstox/normalize.js');
    expect(nameScore('INDIAN RAILWAY FIN CORP L', 'Indian Railway Finance Corporation Ltd')).toBe(4);
    expect(nameScore('GAIL (INDIA) LTD', 'GAIL (India) Ltd')).toBe(2);
    expect(nameScore('UNION BANK OF INDIA', 'Union Bank of India')).toBe(4);
    expect(nameScore('INDIAN OIL CORP LTD', 'Indian Railway Finance Corporation Ltd')).toBe(1);
  });
});

describe('Upstox one-time sync', () => {
  it('stores Upstox holdings once; later syncs take cost from the copy without calling Upstox', async () => {
    const f = okFetch();
    const repo = new MemoryRepository();
    const a = createApp(loadConfig({ INDMONEY_MODE: 'mock' } as NodeJS.ProcessEnv), repo, new SourceWithUpstoxRows(), {
      upstox: new UpstoxClient(TOKEN, undefined, f as unknown as typeof fetch),
    }).app;

    // Before: a refresh doesn't touch Upstox, and the Upstox row has no cost.
    await request(a).post('/api/sync/refresh');
    expect(f).not.toHaveBeenCalled();
    expect((await request(a).get('/api/connections/upstox')).body).toMatchObject({ status: 'configured', snapshot: null });

    const once = await request(a).post('/api/connections/upstox/sync-once');
    expect(once.body).toMatchObject({ ok: true, holdings: 3, refreshed: true });
    expect(f).toHaveBeenCalledTimes(1);
    expect((await repo.forUser(1).latestUpstoxSnapshot())!.rows).toHaveLength(3);

    // INDmoney's row keeps its name and today's value, and gets the cost from Upstox (120.5 × 28).
    const holdings = (await request(a).get('/api/portfolio/holdings')).body.holdings;
    expect(holdings.find((h: { assetName: string }) => h.assetName === 'Indian Railway Finance Corporation Ltd'))
      .toMatchObject({ broker: 'Upstox', investedAmount: 3374, currentValue: 2084.6, profitLoss: -1289.4, symbol: 'IRFC' });
    // RELIANCE is only in Upstox: added from the copy (no cost known there, so no P&L), without a stale day change.
    expect(holdings.filter((h: { broker: string }) => h.broker === 'Upstox')).toHaveLength(2);
    expect(holdings.find((h: { symbol: string }) => h.symbol === 'RELIANCE')).toMatchObject({ source: 'upstox', currentValue: 2800, investedAmount: null, dayChange: null });

    // Later refreshes reuse the copy: still one call to Upstox in total.
    const r = await request(a).post('/api/sync/refresh');
    expect(r.body.sync.warnings.some((w: string) => /^Upstox: from the copy synced .*cost applied to 1 holding\(s\) and 1 holding\(s\) INDmoney doesn't report added/.test(w))).toBe(true);
    expect(f).toHaveBeenCalledTimes(1);
    const status = (await request(a).get('/api/connections/upstox')).body;
    expect(status).toMatchObject({ status: 'synced', snapshot: { holdings: 3 }, lastSync: { status: 'ok', replaced: 1, added: 1 } });
    expect(JSON.stringify(status)).not.toContain(TOKEN);
  });

  it('says why when Upstox refuses the one-time sync, and stores nothing', async () => {
    const repo = new MemoryRepository();
    const a = createApp(loadConfig({ INDMONEY_MODE: 'mock' } as NodeJS.ProcessEnv), repo, new SourceWithUpstoxRows(), {
      upstox: new UpstoxClient(TOKEN, undefined, okFetch(null, 403) as unknown as typeof fetch),
    }).app;
    const once = await request(a).post('/api/connections/upstox/sync-once');
    expect(once.status).toBe(403);
    expect(once.body.error.code).toBe('forbidden');
    expect(await repo.forUser(1).latestUpstoxSnapshot()).toBeNull();
  });

  it('reports not configured without a token', async () => {
    const a = app(new UpstoxClient(undefined));
    expect((await request(a).get('/api/connections/upstox')).body).toMatchObject({ configured: false, status: 'not_configured', tokenExpiresAt: null });
    expect((await request(a).post('/api/connections/upstox/sync-once')).status).toBe(400);
  });
});
