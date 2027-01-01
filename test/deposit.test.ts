import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { daysBetween, depositInfo, depositValue } from '../src/domain/deposit.js';
import { MockSource } from '../src/mcp/mockSource.js';
import { MemoryRepository } from '../src/repositories/memoryRepository.js';

const setup = () => {
  const repo = new MemoryRepository();
  const { app } = createApp(loadConfig({ INDMONEY_MODE: 'mock' } as NodeJS.ProcessEnv), repo, new MockSource(), { today: () => '2026-10-24' });
  return { app, repo };
};
const fd = { name: 'SBI FD', assetType: 'Fixed Deposits', investedAmount: 100000, currentValue: 103000 };
const terms = { startDate: '2026-01-01', maturityDate: '2027-01-01', interestRate: 7 };

describe('fixed deposit maths', () => {
  it('compounds quarterly for a year or more, simple interest under six months', () => {
    // 1 lakh at 7% for a year, compounded quarterly: 1,07,186.
    expect(depositValue(100000, 7, 365)).toBeCloseTo(107185.9, 0);
    // 90 days simple interest: 100000 × 7% × 90/365 = 1,726.03.
    expect(depositValue(100000, 7, 90)).toBe(101726.03);
    expect(depositValue(100000, 7, 0)).toBe(100000);
  });

  it('works out the term, time left and value today', () => {
    const d = depositInfo(terms, 100000, '2026-07-02');
    expect(d.termDays).toBe(365);
    expect(d.daysToMaturity).toBe(daysBetween('2026-07-02', '2027-01-01'));
    expect(d.maturityValue).toBeCloseTo(107185.9, 0);
    expect(d.valueToday!).toBeGreaterThan(100000);
    expect(d.valueToday!).toBeLessThan(d.maturityValue!);
    // After maturity the value stops growing and the days left go negative.
    const after = depositInfo(terms, 100000, '2027-03-01');
    expect(after.daysToMaturity).toBeLessThan(0);
    expect(after.valueToday).toBe(after.maturityValue);
  });

  it('skips the amounts without a start date or invested amount', () => {
    const d = depositInfo({ ...terms, startDate: null }, 100000, '2026-07-02');
    expect(d.termDays).toBeNull();
    expect(d.maturityValue).toBeNull();
    expect(depositInfo(terms, null, '2026-07-02').maturityValue).toBeNull();
  });
});

describe('fixed deposits API', () => {
  it('saves the terms and shows them on the holding', async () => {
    const { app } = setup();
    const created = await request(app).post('/api/investments/manual').send({ ...fd, deposit: terms });
    expect(created.status).toBe(201);
    expect(created.body.deposit).toEqual(terms);
    const row = (await request(app).get('/api/portfolio/holdings')).body.holdings.find((h: { id: string }) => h.id === `manual-${created.body.id}`);
    expect(row.deposit).toMatchObject({ ...terms, termDays: 365 });
    expect(row.deposit.maturityValue).toBeCloseTo(107185.9, 0);
  });

  it('keeps the terms when an edit leaves them out, and removes them on null', async () => {
    const { app } = setup();
    const { id } = (await request(app).post('/api/investments/manual').send({ ...fd, deposit: terms })).body;
    const kept = await request(app).put(`/api/investments/manual/${id}`).send({ ...fd, currentValue: 104000 });
    expect(kept.body.deposit).toEqual(terms);
    const changed = await request(app).put(`/api/investments/manual/${id}`).send({ ...fd, deposit: { ...terms, interestRate: 7.25 } });
    expect(changed.body.deposit.interestRate).toBe(7.25);
    const removed = await request(app).put(`/api/investments/manual/${id}`).send({ ...fd, deposit: null });
    expect(removed.body.deposit).toBeNull();
  });

  it('rejects terms that make no sense', async () => {
    const { app } = setup();
    for (const deposit of [
      { ...terms, maturityDate: '2025-12-31' },
      { ...terms, interestRate: 0 },
      { ...terms, interestRate: 45 },
      { ...terms, maturityDate: '31-12-2027' },
      { startDate: null, interestRate: 7 },
    ]) {
      const res = await request(app).post('/api/investments/manual').send({ ...fd, deposit });
      expect(res.status, JSON.stringify(deposit)).toBe(400);
    }
  });
});
