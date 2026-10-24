import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { computeGoalProgress, overlaps, type Goal } from '../src/domain/goals.js';
import type { Holding } from '../src/domain/types.js';
import { MockSource } from '../src/mcp/mockSource.js';
import { MemoryRepository } from '../src/repositories/memoryRepository.js';

const h = (assetType: string, currentValue: number | null, currency = 'INR', id = Math.random().toString(36), assetName = 'x'): Holding => ({
  id, assetName, assetType, symbol: null, broker: null, currency,
  currencyAssumed: false, quantity: null, investedAmount: null, currentValue, profitLoss: null, returnPct: null,
});
const goal = (o: Partial<Goal> = {}): Goal => ({
  id: 1, name: 'Retire', targetAmount: 1000, targetDate: '2027-01-24', assetTypes: ['EPF', 'NPS'], holdings: [],
  startAmount: 400, startDate: '2026-10-24', closedAt: null, closedAmount: null, enabled: true, createdAt: '', updatedAt: '', ...o,
});

describe('computeGoalProgress', () => {
  const holdings = [h('EPF', 300), h('NPS', 100), h('NPS', null), h('Gold', 999), h('EPF', 50, 'USD')];

  it('sums only chosen INR asset types and computes the monthly amount without returns', () => {
    const p = computeGoalProgress(goal(), holdings, '2026-10-24');
    expect(p).toMatchObject({
      currentAmount: 400, progressPct: 40, remainingAmount: 600, monthsLeft: 3, monthlyNeeded: 200,
      status: 'on_track', missingAssetTypes: [], expectedAmount: 400, shortfall: 0,
    });
  });

  it('marks achieved and past-target goals', () => {
    expect(computeGoalProgress(goal({ targetAmount: 400 }), holdings, '2026-10-24')).toMatchObject({
      status: 'achieved', remainingAmount: 0, monthlyNeeded: null, progressPct: 100,
    });
    expect(computeGoalProgress(goal({ targetDate: '2026-10-01' }), holdings, '2026-10-24')).toMatchObject({
      status: 'past_target_date', monthsLeft: 0, monthlyNeeded: null,
    });
  });

  it('needs at least one month and reports asset types missing from the sync', () => {
    const p = computeGoalProgress(goal({ targetDate: '2026-10-30', assetTypes: ['EPF', 'Crypto'] }), holdings, '2026-10-24');
    expect(p.monthsLeft).toBe(1);
    expect(p.monthlyNeeded).toBe(700);
    expect(p.missingAssetTypes).toEqual(['Crypto']);
    // 24 Oct → 23 Jan is 2 whole months, not 3
    expect(computeGoalProgress(goal({ targetDate: '2027-01-23' }), holdings, '2026-10-24').monthsLeft).toBe(2);
  });

  it('is behind when below the straight line from start to target', () => {
    // Started at 0 on 2026-01-01, target 1000 on 2027-01-01; halfway through the year 500 is expected.
    const g = goal({ startAmount: 0, startDate: '2026-01-01', targetDate: '2027-01-01' });
    const p = computeGoalProgress(g, holdings, '2026-07-02');
    expect(p.status).toBe('behind');
    expect(p.expectedAmount).toBeCloseTo(500, -1);
    expect(p.shortfall).toBeCloseTo(100, -1);
    // Ahead of the line is on track
    expect(computeGoalProgress(g, holdings, '2026-03-01').status).toBe('on_track');
  });

  it('closed goals freeze at the closing amount', () => {
    const p = computeGoalProgress(goal({ closedAt: '2026-10-24T00:00:00Z', closedAmount: 1200 }), [], '2027-06-01');
    expect(p).toMatchObject({ status: 'closed', currentAmount: 1200, progressPct: 120, monthlyNeeded: null });
  });

  it('paused goals show the amount but no pace or monthly target', () => {
    const p = computeGoalProgress(goal({ enabled: false, startAmount: 0, startDate: '2026-01-01' }), holdings, '2026-10-24');
    expect(p).toMatchObject({ status: 'paused', currentAmount: 400, progressPct: 40, monthlyNeeded: null, expectedAmount: null, shortfall: null });
  });

  it('returns no_data before any sync', () => {
    expect(computeGoalProgress(goal(), null, '2026-10-24')).toMatchObject({ status: 'no_data', currentAmount: null });
  });

  it('flags asset types and tagged holdings shared between goals', () => {
    expect(overlaps([goal(), goal({ id: 2, assetTypes: ['NPS', 'Gold'] })], holdings)).toEqual(['NPS']);
    const elss = h('Mutual Funds', 500, 'INR', 'elss', 'HDFC ELSS');
    const bmw = goal({ id: 3, assetTypes: [], holdings: [{ key: 'elss', name: 'HDFC ELSS', assetType: 'Mutual Funds' }] });
    expect(overlaps([bmw, goal({ id: 4, assetTypes: ['Mutual Funds'] })], [elss])).toEqual(['HDFC ELSS']);
    expect(overlaps([bmw, goal()], [elss])).toEqual([]);
  });

  it('counts tagged holdings, once even when their asset type is also chosen', () => {
    const elss = h('Mutual Funds', 500, 'INR', 'elss', 'HDFC ELSS');
    const other = h('Mutual Funds', 200, 'INR', 'other', 'Other MF');
    const tag = [{ key: 'elss', name: 'HDFC ELSS', assetType: 'Mutual Funds' }];
    expect(computeGoalProgress(goal({ assetTypes: [], holdings: tag }), [elss, other], '2026-10-24').currentAmount).toBe(500);
    expect(computeGoalProgress(goal({ assetTypes: ['Mutual Funds'], holdings: tag }), [elss, other], '2026-10-24').currentAmount).toBe(700);
    const sold = computeGoalProgress(goal({ assetTypes: [], holdings: tag }), [other], '2026-10-24');
    expect(sold).toMatchObject({ currentAmount: 0, missingHoldings: ['HDFC ELSS'] });
  });
});

describe('goals API', () => {
  const setup = () => {
    const repo = new MemoryRepository();
    const { app } = createApp(loadConfig({ INDMONEY_MODE: 'mock' } as NodeJS.ProcessEnv), repo, new MockSource(), {
      today: () => '2026-10-24',
    });
    return { app, repo };
  };
  const body = { name: 'Emergency fund', targetAmount: 500000, targetDate: '2027-10-24', assetTypes: ['Mutual Funds', 'Mutual Funds', 'Gold'] };

  it('creates, lists with progress, updates and deletes a goal', async () => {
    const { app } = setup();
    await request(app).post('/api/sync/refresh');
    const created = await request(app).post('/api/goals').send(body);
    expect(created.status).toBe(201);
    expect(created.body.assetTypes).toEqual(['Mutual Funds', 'Gold']);

    const list = await request(app).get('/api/goals');
    expect(list.body.dataSource).toBe('mock');
    expect(list.body.availableAssetTypes.map((a: { assetType: string }) => a.assetType)).toContain('Mutual Funds');
    // Mock: Mutual Funds 182340.5 + 248910.2, Gold 47125
    expect(list.body.goals[0]).toMatchObject({
      currentAmount: 478375.7, status: 'on_track', monthsLeft: 12, startAmount: 478375.7, startDate: '2026-10-24',
    });

    const id = created.body.id;
    const upd = await request(app).put(`/api/goals/${id}`).send({ ...body, targetAmount: 400000 });
    expect(upd.status).toBe(200);
    expect((await request(app).get('/api/goals')).body.goals[0].status).toBe('achieved');

    const off = await request(app).patch(`/api/goals/${id}/enabled`).send({ enabled: false });
    expect(off.body.enabled).toBe(false);
    expect((await request(app).get('/api/goals')).body.goals[0].status).toBe('paused');
    expect((await request(app).post(`/api/goals/${id}/close`)).status).toBe(409);
    expect((await request(app).patch(`/api/goals/${id}/enabled`).send({ enabled: 'no' })).status).toBe(400);
    await request(app).patch(`/api/goals/${id}/enabled`).send({ enabled: true });

    const closed = await request(app).post(`/api/goals/${id}/close`);
    expect(closed.status).toBe(200);
    expect(closed.body.closedAmount).toBe(478375.7);
    expect((await request(app).get('/api/goals')).body.goals[0].status).toBe('closed');
    expect((await request(app).put(`/api/goals/${id}`).send(body)).status).toBe(409);
    expect((await request(app).patch(`/api/goals/${id}/enabled`).send({ enabled: false })).status).toBe(409);
    expect((await request(app).post(`/api/goals/${id}/reopen`)).body.closedAt).toBeNull();

    expect((await request(app).delete(`/api/goals/${id}`)).status).toBe(204);
    expect((await request(app).get('/api/goals')).body.goals).toEqual([]);
    expect((await request(app).delete(`/api/goals/${id}`)).status).toBe(404);
  });

  it('creates a goal that counts one specific holding', async () => {
    const { app } = setup();
    await request(app).post('/api/sync/refresh');
    const list = await request(app).get('/api/goals');
    const fund = list.body.availableHoldings.find((x: { name: string }) => x.name === 'MOCK Flexi Cap Fund');
    expect(fund).toMatchObject({ assetType: 'Mutual Funds', currentValue: 248910.2 });
    const created = await request(app).post('/api/goals').send({
      name: 'Car', targetAmount: 8000000, targetDate: '2030-10-31', assetTypes: [],
      holdings: [{ key: fund.key, name: fund.name, assetType: fund.assetType }],
    });
    expect(created.status).toBe(201);
    const g = (await request(app).get('/api/goals')).body.goals[0];
    expect(g).toMatchObject({ currentAmount: 248910.2, startAmount: 248910.2, status: 'on_track', missingHoldings: [] });
  });

  it('rejects invalid goals with a clear message', async () => {
    const { app } = setup();
    const cases: [Record<string, unknown>, RegExp][] = [
      [{ ...body, name: '  ' }, /Name is required/],
      [{ ...body, targetAmount: 0 }, /more than ₹0/],
      [{ ...body, targetDate: '2027-02-30' }, /real date/],
      [{ ...body, assetTypes: [] }, /at least one asset type or holding/],
    ];
    for (const [b, msg] of cases) {
      const res = await request(app).post('/api/goals').send(b);
      expect(res.status).toBe(400);
      expect(res.body.error.message).toMatch(msg);
    }
    expect((await request(app).put('/api/goals/999').send(body)).status).toBe(404);
    const g = await request(app).post('/api/goals').send({ ...body, targetAmount: 1e12 });
    const res = await request(app).post(`/api/goals/${g.body.id}/close`);
    expect(res.status).toBe(409);
    expect(res.body.error.message).toMatch(/Only an achieved goal/);
  });
});
