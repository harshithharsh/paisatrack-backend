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
    expect(s.body.summary).toMatchObject({ totalCurrentValue: 107500, totalInvested: 100000, totalProfitLoss: 7500, netWorth: null });
    expect(s.body.summary.manual).toEqual({ count: 1, currentValue: 107500 });
  });

  it('merges into holdings, totals, allocation and goals, leaving reported net worth alone', async () => {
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
    expect(after.netWorth).toEqual(before.netWorth);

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
