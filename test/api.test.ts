import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { MockSource } from '../src/mcp/mockSource.js';
import { AuthorizationRequiredError, type PortfolioSource } from '../src/mcp/types.js';
import { MemoryRepository } from '../src/repositories/memoryRepository.js';

const config = loadConfig({ INDMONEY_MODE: 'mock' } as NodeJS.ProcessEnv);

function setup(source: PortfolioSource = new MockSource()) {
  const repo = new MemoryRepository();
  const { app } = createApp(config, repo, source);
  return { app, repo };
}

describe('REST API', () => {
  it('reports health', async () => {
    const res = await request(setup().app).get('/api/health');
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ status: 'ok', database: 'up' });
  });

  it('marks data unavailable before the first sync', async () => {
    const { app } = setup();
    const res = await request(app).get('/api/dashboard/summary');
    expect(res.body.available).toBe(false);
    const perf = await request(app).get('/api/portfolio/performance');
    expect(perf.body.available).toBe(false);
  });

  it('refresh populates summary, holdings and allocation, labelled as mock', async () => {
    const { app, repo } = setup();
    const r = await request(app).post('/api/sync/refresh');
    expect(r.status).toBe(200);
    expect(r.body.sync.status).toBe('success');

    const summary = await request(app).get('/api/dashboard/summary');
    expect(summary.body.dataSource).toBe('mock');
    expect(summary.body.summary.holdingsCount).toBe(7);
    // One mock holding has an unknown cost basis, so it is excluded from invested/P&L.
    expect(summary.body.summary.coverage.withCostBasis).toBe(6);
    // PaisaTrack's own net worth: holdings minus liabilities.
    const nw = summary.body.summary.netWorth;
    expect(nw.source).toBe('paisatrack');
    expect(nw.assets).toBe(summary.body.summary.totalCurrentValue);
    expect(nw.value).toBeCloseTo(nw.assets - nw.liabilities, 2);

    const holdings = await request(app).get('/api/portfolio/holdings');
    expect(holdings.body.holdings).toHaveLength(7);
    const alloc = await request(app).get('/api/portfolio/allocation');
    const total = alloc.body.allocation.reduce((a: number, s: { percentage: number }) => a + s.percentage, 0);
    expect(total).toBeCloseTo(100, 0);
    expect(repo.forUser(1).raw).toHaveLength(2);
  });

  it('serves liabilities from the snapshot after a sync', async () => {
    const { app } = setup();
    expect((await request(app).get('/api/portfolio/liabilities')).body.available).toBe(false);
    await request(app).post('/api/sync/refresh');
    const res = await request(app).get('/api/portfolio/liabilities');
    // INDmoney's loans only: its credit cards are left out, as cards are the Budget page's.
    expect(res.body).toMatchObject({ available: true, dataSource: 'mock', source: 'reported_by_indmoney', total: 380000, reportedItemsTotal: 380000, manualTotal: 0 });
    expect(res.body.items).toHaveLength(1);
    expect(res.body.items.some((l: { kind: string }) => l.kind === 'credit_card')).toBe(false);
    const summary = await request(app).get('/api/dashboard/summary');
    expect(summary.body.summary.liabilities).toEqual({ value: 380000, source: 'reported_by_indmoney' });
  });

  it('builds performance only from two or more syncs', async () => {
    const { app } = setup();
    await request(app).post('/api/sync/refresh');
    await request(app).post('/api/sync/refresh');
    const perf = await request(app).get('/api/portfolio/performance');
    expect(perf.body.available).toBe(true);
    expect(perf.body.source).toBe('local_sync_history');
    expect(perf.body.points).toHaveLength(2);
  });

  it('records a failed sync and surfaces the error in connection status', async () => {
    const failing = Object.assign(new MockSource(), {
      fetchPortfolio: async () => {
        throw new AuthorizationRequiredError();
      },
    });
    const { app } = setup(failing);
    const r = await request(app).post('/api/sync/refresh');
    expect(r.status).toBe(502);
    expect(r.body.sync.error).toMatch(/authorization is required/);
    const conn = await request(app).get('/api/connections/indmoney');
    expect(conn.body.lastSync.status).toBe('failed');
    expect(conn.body.lastSuccessfulSyncAt).toBeNull();
  });

  it('connection test lists tools and returns 401 when authorization is needed', async () => {
    const ok = await request(setup().app).post('/api/connections/indmoney/test');
    expect(ok.body.ok).toBe(true);
    expect(ok.body.toolCount).toBe(2);

    const unauth = Object.assign(new MockSource(), {
      listTools: async () => {
        throw new AuthorizationRequiredError();
      },
    });
    const res = await request(setup(unauth).app).post('/api/connections/indmoney/test');
    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('authorization_required');
  });

  it('never leaks secrets in the connection status response', async () => {
    const res = await request(setup().app).get('/api/connections/indmoney');
    expect(JSON.stringify(res.body)).not.toMatch(/access_token|refresh_token|client_secret/);
  });

  it('exposes no write/trade routes', async () => {
    const res = await request(setup().app).post('/api/orders').send({});
    expect(res.status).toBe(404);
  });
});
