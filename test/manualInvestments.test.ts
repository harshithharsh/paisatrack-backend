import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { MockSource } from '../src/mcp/mockSource.js';
import { MemoryRepository } from '../src/repositories/memoryRepository.js';

const setup = () => {
  const repo = new MemoryRepository();
  const { app } = createApp(loadConfig({ INDMONEY_MODE: 'mock' } as NodeJS.ProcessEnv), repo, new MockSource(), { today: () => '2026-10-24' });
  return { app, repo };
};
const fd = { name: 'SBI FD', assetType: 'Fixed Deposits', investedAmount: 100000, currentValue: 107500 };

describe('manual investments API', () => {
  it('creates, lists, updates and deletes', async () => {
    const { app } = setup();
    const created = await request(app).post('/api/investments/manual').send(fd);
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({ ...fd, quantity: null });
    const id = created.body.id;
    expect((await request(app).get('/api/investments/manual')).body.investments).toHaveLength(1);
    const upd = await request(app).put(`/api/investments/manual/${id}`).send({ ...fd, currentValue: 110000 });
    expect(upd.body.currentValue).toBe(110000);
    expect((await request(app).delete(`/api/investments/manual/${id}`)).status).toBe(204);
    expect((await request(app).delete(`/api/investments/manual/${id}`)).status).toBe(404);
  });

  it('rejects invalid input', async () => {
    const { app } = setup();
    for (const [b, msg] of [
      [{ ...fd, name: ' ' }, /Name is required/],
      [{ ...fd, currentValue: -1 }, /cannot be negative/],
      [{ ...fd, currentValue: undefined }, /Required|expected number/i],
    ] as const) {
      const res = await request(app).post('/api/investments/manual').send(b);
      expect(res.status).toBe(400);
      expect(res.body.error.message).toMatch(msg);
    }
  });

  it('shows manual investments even before any INDmoney sync', async () => {
    const { app } = setup();
    await request(app).post('/api/investments/manual').send(fd);
    const s = await request(app).get('/api/dashboard/summary');
    expect(s.body).toMatchObject({ available: true, asOf: null });
    expect(s.body.summary).toMatchObject({
      totalCurrentValue: 107500, totalInvested: 100000, totalProfitLoss: 7500,
      netWorth: { value: 107500, source: 'paisatrack', assets: 107500, liabilities: 0 },
    });
    expect(s.body.summary.manual).toEqual({ count: 1, currentValue: 107500 });
  });

  it('takes your own liabilities off net worth', async () => {
    const { app } = setup();
    await request(app).post('/api/investments/manual').send(fd);
    await request(app).post('/api/liabilities/manual').send({ name: 'Car loan', kind: 'loan', lender: null, amount: 7500, dueDate: null });
    const s = (await request(app).get('/api/dashboard/summary')).body.summary;
    expect(s.netWorth).toEqual({ value: 100000, source: 'paisatrack', assets: 107500, liabilities: 7500 });
  });

  it('merges into holdings, totals, allocation, net worth and goals', async () => {
    const { app } = setup();
    await request(app).post('/api/sync/refresh');
    const before = (await request(app).get('/api/dashboard/summary')).body.summary;
    const { body: m } = await request(app).post('/api/investments/manual').send(fd);

    const holdings = (await request(app).get('/api/portfolio/holdings')).body.holdings;
    const row = holdings.find((h: { id: string }) => h.id === `manual-${m.id}`);
    expect(row).toMatchObject({ assetName: 'SBI FD', broker: 'Manual', source: 'manual', profitLoss: 7500, returnPct: 7.5 });

    const after = (await request(app).get('/api/dashboard/summary')).body.summary;
    expect(after.totalCurrentValue).toBeCloseTo(before.totalCurrentValue + 107500, 2);
    expect(after.holdingsCount).toBe(before.holdingsCount + 1);
    expect(after.netWorth.value).toBeCloseTo(before.netWorth.value + 107500, 2);

    const alloc = (await request(app).get('/api/portfolio/allocation')).body.allocation;
    expect(alloc.find((a: { assetType: string }) => a.assetType === 'Fixed Deposits')).toMatchObject({ currentValue: 107500 });

    const goal = await request(app).post('/api/goals').send({
      name: 'Car', targetAmount: 500000, targetDate: '2028-10-31', assetTypes: [],
      holdings: [{ key: `manual-${m.id}`, name: 'SBI FD', assetType: 'Fixed Deposits' }],
    });
    expect(goal.status).toBe(201);
    const g = (await request(app).get('/api/goals')).body;
    expect(g.goals[0]).toMatchObject({ currentAmount: 107500, missingHoldings: [] });
    expect(g.availableHoldings.some((h: { key: string }) => h.key === `manual-${m.id}`)).toBe(true);
  });
});

describe('hidden synced holdings', () => {
  it('leaves a hidden synced holding out of holdings and totals, and brings it back when unhidden', async () => {
    const { app } = setup();
    await request(app).post('/api/sync/refresh');
    const all = (await request(app).get('/api/portfolio/holdings')).body.holdings as { assetName: string; broker: string | null; currentValue: number }[];
    const target = all[0];
    const before = (await request(app).get('/api/dashboard/summary')).body.summary;

    const hide = await request(app).post('/api/portfolio/hidden').send({ name: target.assetName, broker: target.broker });
    expect(hide.body.hidden).toEqual([{ name: target.assetName, broker: target.broker }]);
    const after = (await request(app).get('/api/portfolio/holdings')).body.holdings as { assetName: string }[];
    expect(after).toHaveLength(all.length - 1);
    expect(after.some((h) => h.assetName === target.assetName)).toBe(false);
    const s = (await request(app).get('/api/dashboard/summary')).body.summary;
    expect(s.totalCurrentValue).toBeCloseTo(before.totalCurrentValue - target.currentValue, 2);

    // Still hidden after the next sync.
    await request(app).post('/api/sync/refresh');
    expect((await request(app).get('/api/portfolio/holdings')).body.holdings).toHaveLength(all.length - 1);

    await request(app).delete('/api/portfolio/hidden').send({ name: target.assetName, broker: target.broker });
    expect((await request(app).get('/api/portfolio/holdings')).body.holdings).toHaveLength(all.length);
  });
});

describe('renaming an asset class', () => {
  it('renames synced and manual holdings together, merges into an existing class, and keeps it after a sync', async () => {
    const { app } = setup();
    await request(app).post('/api/sync/refresh');
    await request(app).post('/api/investments/manual').send({ ...fd, assetType: 'Fixed Deposits' });
    const types = async () => {
      const hs = (await request(app).get('/api/portfolio/holdings')).body.holdings as { assetType: string; source?: string }[];
      return hs;
    };
    const before = await types();
    const synced = before.find((h) => h.source !== 'manual')!.assetType;

    // Rename a synced class.
    expect((await request(app).post('/api/portfolio/asset-types/rename').send({ from: synced, to: '' })).status).toBe(400);
    await request(app).post('/api/portfolio/asset-types/rename').send({ from: synced, to: 'My class' });
    let now = await types();
    expect(now.some((h) => h.assetType === synced)).toBe(false);
    expect(now.filter((h) => h.assetType === 'My class')).toHaveLength(before.filter((h) => h.assetType === synced).length);

    // Merge the manual FD class into it, then rename the merged class again.
    await request(app).post('/api/portfolio/asset-types/rename').send({ from: 'Fixed Deposits', to: 'My class' });
    await request(app).post('/api/portfolio/asset-types/rename').send({ from: 'My class', to: 'Savings' });
    await request(app).post('/api/sync/refresh');
    now = await types();
    expect(now.some((h) => h.assetType === 'My class' || h.assetType === 'Fixed Deposits')).toBe(false);
    expect(now.find((h) => h.source === 'manual')!.assetType).toBe('Savings');
    expect(now.filter((h) => h.assetType === 'Savings').length).toBe(before.filter((h) => h.assetType === synced || h.assetType === 'Fixed Deposits').length);
  });
});
