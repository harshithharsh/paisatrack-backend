import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { MockSource } from '../src/mcp/mockSource.js';
import { MemoryRepository } from '../src/repositories/memoryRepository.js';
import { refreshUserPrices } from '../src/services/livePrices.js';
import { createPriceService, marketOpen, parseNavAll, type PriceService } from '../src/services/prices.js';

const NAV_FILE = [
  'Scheme Code;ISIN Div Payout/ ISIN Growth;ISIN Div Reinvestment;Scheme Name;Net Asset Value;Date',
  '',
  'Open Ended Schemes(Equity Scheme - Flexi Cap Fund)',
  'PPFAS Mutual Fund',
  '122639;INF879O01027;-;Parag Parikh Flexi Cap Fund - Direct Plan - Growth;85.1234;14-Nov-2026',
  '120503;INF846K01EW2;-;Axis ELSS Tax Saver Fund - Direct Plan - Growth;99.50;14-Nov-2026',
  '999999;-;-;Broken line;N.A.;14-Nov-2026',
  'Axis Mutual Fund',
  '135762;INF846K01WO1;-;Axis Children\'s Fund;Direct Plan;Growth Option;31.2107;17-Nov-2026',
].join('\n');

const yahooChart = (price: number, prev: number) => ({
  chart: { result: [{ meta: { regularMarketPrice: price, chartPreviousClose: prev, regularMarketTime: 1794900000 } }] },
});

/** A fetch that answers from a table and records every URL it was asked for. */
function fakeFetch(answer: (url: string) => { status?: number; body: unknown } | null) {
  const urls: string[] = [];
  const fetcher = (async (input: string | URL) => {
    const url = String(input);
    urls.push(url);
    const a = answer(url);
    if (!a) throw new Error('offline');
    const text = typeof a.body === 'string' ? a.body : JSON.stringify(a.body);
    return new Response(text, { status: a.status ?? 200 });
  }) as typeof fetch;
  return { fetcher, urls };
}

/** Fixed prices, for the API tests. */
const fixedPrices = (price: number | null): PriceService => ({
  quote: async () => (price === null ? null : { lastPrice: price, prevClose: price - 10, priceAt: '2026-11-17T10:00:00.000Z' }),
  search: async () => [{ kind: 'stock', ref: 'RELIANCE.NS', name: 'Reliance Industries Limited', market: 'NSE' }],
});

const setup = (prices: PriceService) => {
  const repo = new MemoryRepository();
  const { app } = createApp(loadConfig({ INDMONEY_MODE: 'mock' } as NodeJS.ProcessEnv), repo, new MockSource(), { today: () => '2026-11-17', prices });
  return { app, repo };
};
const stock = { name: 'Reliance', assetType: 'Indian Stocks', quantity: 10, investedAmount: 20000, currentValue: 25000, priceKind: 'stock', priceRef: 'RELIANCE.NS' };

describe('price sources', () => {
  it('reads AMFI NAVs and skips lines without a number', () => {
    const map = parseNavAll(NAV_FILE);
    expect(map.size).toBe(3);
    // The newer layout, with plan and option columns.
    expect(map.get('135762')).toMatchObject({ nav: 31.2107, name: "Axis Children's Fund - Direct Plan - Growth Option" });
    expect(map.get('122639')).toMatchObject({ nav: 85.1234, name: expect.stringContaining('Parag Parikh') });
    expect(map.get('122639')!.date).toBe('2026-11-13T18:30:00.000Z');
  });

  it('knows NSE market hours in IST', () => {
    expect(marketOpen(Date.parse('2026-11-17T04:00:00Z'))).toBe(true); // Tue 09:30 IST
    expect(marketOpen(Date.parse('2026-11-17T03:30:00Z'))).toBe(false); // Tue 09:00 IST
    expect(marketOpen(Date.parse('2026-11-17T10:30:00Z'))).toBe(false); // Tue 16:00 IST
    expect(marketOpen(Date.parse('2026-11-15T05:00:00Z'))).toBe(false); // Sunday
  });

  it('quotes a stock, caches it, and keeps the last price when Yahoo fails', async () => {
    let up = true;
    let t = Date.parse('2026-11-17T05:00:00Z');
    const { fetcher, urls } = fakeFetch((u) => (up && u.includes('/chart/RELIANCE.NS') ? { body: yahooChart(2900, 2850) } : null));
    const prices = createPriceService({ fetcher, now: () => t });
    expect(await prices.quote('stock', 'RELIANCE.NS')).toMatchObject({ lastPrice: 2900, prevClose: 2850 });
    await prices.quote('stock', 'RELIANCE.NS');
    expect(urls).toHaveLength(1); // cached for 5 minutes in market hours
    up = false;
    t += 6 * 60 * 1000;
    expect(await prices.quote('stock', 'RELIANCE.NS')).toMatchObject({ lastPrice: 2900 }); // source down: last good price
    expect(urls).toHaveLength(2);
  });

  it('quotes a fund from the NAV file and never sends anything but the ticker or code', async () => {
    const { fetcher, urls } = fakeFetch((u) => (u.includes('amfiindia') ? { body: NAV_FILE } : null));
    const prices = createPriceService({ fetcher });
    expect(await prices.quote('mf', '122639')).toMatchObject({ lastPrice: 85.1234, prevClose: null });
    expect(await prices.quote('mf', '1')).toBeNull();
    expect(await prices.quote('stock', 'not a symbol')).toBeNull();
    expect(urls).toEqual(['https://portal.amfiindia.com/spages/NAVAll.txt']);
  });

  it('searches stocks and funds together, and copes with both being down', async () => {
    const { fetcher } = fakeFetch((u) => {
      if (u.includes('/search')) return { body: { quotes: [
        { symbol: 'PARAGPARIKH.NS', quoteType: 'EQUITY', longname: 'Parag Parikh Co' },
        { symbol: 'AAPL', quoteType: 'EQUITY', longname: 'Apple' },
        { symbol: 'PPFAS.BO', quoteType: 'MUTUALFUND', longname: 'Not a stock' },
      ] } };
      if (u.includes('amfiindia')) return { body: NAV_FILE };
      return null;
    });
    const results = await createPriceService({ fetcher }).search('parag parikh');
    expect(results).toEqual([
      { kind: 'stock', ref: 'PARAGPARIKH.NS', name: 'Parag Parikh Co', market: 'NSE' },
      { kind: 'mf', ref: '122639', name: 'Parag Parikh Flexi Cap Fund - Direct Plan - Growth', market: 'Mutual fund' },
    ]);
    expect(await createPriceService({ fetcher: fakeFetch(() => null).fetcher }).search('parag')).toEqual([]);
  });
});

describe('linked investments', () => {
  it('a linked investment takes its value from the price straight away', async () => {
    const { app } = setup(fixedPrices(2900));
    const res = await request(app).post('/api/investments/manual').send(stock);
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({ priceKind: 'stock', priceRef: 'RELIANCE.NS', lastPrice: 2900, currentValue: 29000 });
    const h = (await request(app).get('/api/portfolio/holdings')).body.holdings.find((x: { source: string }) => x.source === 'manual');
    expect(h).toMatchObject({ currentValue: 29000, dayChange: 100, symbol: 'RELIANCE.NS', priceKind: 'stock', lastPrice: 2900 });
  });

  it('keeps the typed value when the price source is down', async () => {
    const { app } = setup(fixedPrices(null));
    const res = await request(app).post('/api/investments/manual').send(stock);
    expect(res.body).toMatchObject({ currentValue: 25000, lastPrice: null });
  });

  it('needs units and a valid ref to link, and an edit without the link fields keeps it', async () => {
    const { app } = setup(fixedPrices(2900));
    expect((await request(app).post('/api/investments/manual').send({ ...stock, quantity: null })).body.error.message).toMatch(/units/);
    expect((await request(app).post('/api/investments/manual').send({ ...stock, priceRef: 'drop table' })).body.error.message).toMatch(/Pick a stock/);
    const { body } = await request(app).post('/api/investments/manual').send(stock);
    const { priceKind: _k, priceRef: _r, ...plain } = stock;
    const kept = await request(app).put(`/api/investments/manual/${body.id}`).send({ ...plain, name: 'Reliance Ind' });
    expect(kept.body).toMatchObject({ name: 'Reliance Ind', priceKind: 'stock', lastPrice: 2900 });
    const unlinked = await request(app).put(`/api/investments/manual/${body.id}`).send({ ...plain, priceKind: null, priceRef: null });
    expect(unlinked.body).toMatchObject({ priceKind: null, priceRef: null, lastPrice: null });
  });

  it('the Live prices switch turns refreshing off and on', async () => {
    const { app, repo } = setup(fixedPrices(2900));
    expect((await request(app).get('/api/prices/settings')).body).toEqual({ live: true });
    await request(app).put('/api/prices/settings').send({ live: false });
    const { body } = await request(app).post('/api/investments/manual').send(stock);
    expect(body.currentValue).toBe(25000); // off: no price fetched
    await request(app).put('/api/prices/settings').send({ live: true });
    const user = repo.forUser((await repo.usersWithPricedInvestments())[0]);
    expect((await user.listManualInvestments())[0].currentValue).toBe(29000); // turning it on refreshes
    expect(await refreshUserPrices(user, fixedPrices(2900))).toBe(0); // nothing changed since
    expect(await refreshUserPrices(user, fixedPrices(3000))).toBe(1);
    expect((await request(app).get('/api/prices/search?q=reliance')).body.results[0]).toMatchObject({ ref: 'RELIANCE.NS' });
  });
});
