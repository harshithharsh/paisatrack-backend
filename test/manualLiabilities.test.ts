import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { MockSource } from '../src/mcp/mockSource.js';
import { MemoryRepository } from '../src/repositories/memoryRepository.js';
import { UpstoxClient } from '../src/upstox/client.js';

const setup = () => {
  const repo = new MemoryRepository();
  const { app } = createApp(loadConfig({ INDMONEY_MODE: 'mock' } as NodeJS.ProcessEnv), repo, new MockSource(), { upstox: new UpstoxClient(undefined) });
  return { app, repo };
};
const car = { name: 'Car loan', kind: 'loan', lender: 'SBI', amount: 320000, dueDate: null };

describe('manual liabilities', () => {
  it('creates, updates and deletes', async () => {
    const { app } = setup();
    const c = await request(app).post('/api/liabilities/manual').send(car);
    expect(c.status).toBe(201);
    expect(c.body).toMatchObject({ ...car, id: 1 });
    const u = await request(app).put('/api/liabilities/manual/1').send({ ...car, amount: 300000, dueDate: '2026-11-05' });
    expect(u.body).toMatchObject({ amount: 300000, dueDate: '2026-11-05' });
    expect((await request(app).get('/api/liabilities/manual')).body.liabilities).toHaveLength(1);
    expect((await request(app).delete('/api/liabilities/manual/1')).status).toBe(204);
    expect((await request(app).delete('/api/liabilities/manual/1')).status).toBe(404);
  });

  it('rejects invalid input', async () => {
    const { app } = setup();
    for (const [b, msg] of [
      [{ ...car, name: ' ' }, /Name is required/],
      [{ ...car, kind: 'mortgage' }, /loan, credit card or other/],
      [{ ...car, amount: -1 }, /cannot be negative/],
      [{ ...car, dueDate: '2026-02-30' }, /real date/],
    ] as const) {
      const r = await request(app).post('/api/liabilities/manual').send(b);
      expect(r.status).toBe(400);
      expect(r.body.error.message).toMatch(msg);
    }
  });

  it('adds manual debts to INDmoney’s loans on the Liabilities page and the dashboard', async () => {
    const { app } = setup();
    await request(app).post('/api/sync/refresh');
    // Mock INDmoney: loans 3,80,000 (its 32,500 of cards is left out: cards are the Budget page's)
    await request(app).post('/api/liabilities/manual').send(car);
    await request(app).post('/api/liabilities/manual').send({ name: 'Amazon Pay card', kind: 'credit_card', lender: null, amount: 10000, dueDate: '2026-11-10' });
    await request(app).post('/api/liabilities/manual').send({ name: 'Borrowed from friend', kind: 'other', lender: null, amount: 5000, dueDate: null });

    const l = (await request(app).get('/api/portfolio/liabilities')).body;
    expect(l).toMatchObject({
      available: true,
      total: 380000 + 335000,
      loansTotal: 380000 + 320000,
      creditCardsTotal: 10000,
      otherTotal: 5000,
      reportedTotal: 380000,
      reportedItemsTotal: 380000,
      manualTotal: 335000,
    });
    expect(l.items.filter((i: { source?: string }) => i.source === 'manual')).toHaveLength(3);

    const s = (await request(app).get('/api/dashboard/summary')).body.summary;
    expect(s.liabilities).toEqual({ value: 380000, source: 'reported_by_indmoney' });
    expect(s.manualLiabilities).toEqual({ count: 3, total: 335000 });
  });

  it('shows manual liabilities even before any INDmoney sync', async () => {
    const { app } = setup();
    await request(app).post('/api/liabilities/manual').send(car);
    const l = (await request(app).get('/api/portfolio/liabilities')).body;
    expect(l).toMatchObject({ available: true, total: 320000, loansTotal: 320000, reportedTotal: null, manualTotal: 320000 });
  });
});

describe('loan status', () => {
  it('starts Active, keeps the status you set, and validates it', async () => {
    const { app } = setup();
    const m = (await request(app).post('/api/liabilities/manual').send({ name: 'Loan from Ancy', kind: 'loan', lender: null, amount: 35000, dueDate: null })).body;
    const card = (await request(app).post('/api/liabilities/manual').send({ name: 'Card', kind: 'credit_card', lender: null, amount: 500, dueDate: null })).body;
    let items = (await request(app).get('/api/portfolio/liabilities')).body.items;
    const loan = items.find((i: { manualId: number }) => i.manualId === m.id);
    expect(loan).toMatchObject({ status: 'active', statusKey: `manual:${m.id}` });
    expect(items.find((i: { manualId: number }) => i.manualId === card.id).status).toBeUndefined();

    expect((await request(app).put('/api/liabilities/status').send({ key: loan.statusKey, status: 'paused' })).status).toBe(400);
    await request(app).put('/api/liabilities/status').send({ key: loan.statusKey, status: 'closing_soon' });
    items = (await request(app).get('/api/portfolio/liabilities')).body.items;
    expect(items.find((i: { manualId: number }) => i.manualId === m.id).status).toBe('closing_soon');
    await request(app).put('/api/liabilities/status').send({ key: loan.statusKey, status: 'active' });
    items = (await request(app).get('/api/portfolio/liabilities')).body.items;
    expect(items.find((i: { manualId: number }) => i.manualId === m.id).status).toBe('active');
  });

  it('keeps loan amount, type and interest per loan, and a synced loan’s outstanding replaces INDmoney’s everywhere', async () => {
    const { app } = setup();
    await request(app).post('/api/sync/refresh');
    const mine = (await request(app).post('/api/liabilities/manual').send({ ...car, amount: 100000 })).body;
    const before = (await request(app).get('/api/portfolio/liabilities')).body;
    const synced = before.items.find((i: { kind: string; source?: string }) => i.kind === 'loan' && !i.source);
    expect(synced).toMatchObject({ amount: 380000, detail: 'Car Loan', loanAmount: null, interestRate: null });
    expect(before.loanAmountTotal).toBeNull();
    const worthBefore = (await request(app).get('/api/dashboard/summary')).body.summary.netWorth.value;

    // INDmoney's loan: you paid it down to ₹3,00,000, it was ₹5L at 9.5%, and it's a gold loan.
    const saved = await request(app).put('/api/liabilities/edits').send({ key: synced.statusKey, outstanding: 300000, loanAmount: 500000, interestRate: 9.5, loanType: 'Gold loan' });
    expect(saved.status).toBe(200);
    await request(app).put('/api/liabilities/edits').send({ key: `manual:${mine.id}`, loanAmount: 150000, interestRate: 8 });

    const after = (await request(app).get('/api/portfolio/liabilities')).body;
    expect(after.items.find((i: { statusKey?: string }) => i.statusKey === synced.statusKey))
      .toMatchObject({ amount: 300000, reportedAmount: 380000, detail: 'Gold loan', loanAmount: 500000, interestRate: 9.5 });
    expect(after.items.find((i: { manualId?: number }) => i.manualId === mine.id)).toMatchObject({ amount: 100000, loanAmount: 150000, interestRate: 8 });
    expect(after).toMatchObject({ loansTotal: 400000, total: before.total - 80000, loanAmountTotal: 650000 });
    // The new outstanding counts in net worth too.
    expect((await request(app).get('/api/dashboard/summary')).body.summary.netWorth.value).toBe(worthBefore + 80000);

    // Your own loan's outstanding stays on the loan; unknown keys and bad values are refused.
    expect((await request(app).put('/api/liabilities/edits').send({ key: `manual:${mine.id}`, outstanding: 1 })).status).toBe(400);
    expect((await request(app).put('/api/liabilities/edits').send({ key: 'manual:9999', loanAmount: 1 })).status).toBe(404);
    expect((await request(app).put('/api/liabilities/edits').send({ key: synced.statusKey, interestRate: 140 })).status).toBe(400);

    // Clearing the outstanding goes back to INDmoney's figure; the rest stays.
    await request(app).put('/api/liabilities/edits').send({ key: synced.statusKey, outstanding: null });
    const cleared = (await request(app).get('/api/portfolio/liabilities')).body.items.find((i: { statusKey?: string }) => i.statusKey === synced.statusKey);
    expect(cleared).toMatchObject({ amount: 380000, loanAmount: 500000, detail: 'Gold loan' });
    expect(cleared.reportedAmount).toBeUndefined();
  });

  it('counts a loan you marked Closed as ₹0 everywhere, and its amount again once reopened', async () => {
    const { app } = setup();
    await request(app).post('/api/sync/refresh');
    const gold = (await request(app).post('/api/liabilities/manual').send({ ...car, name: 'Gold Loan', amount: 92000 })).body;
    await request(app).post('/api/liabilities/manual').send({ name: 'Borrowed from friend', kind: 'other', lender: null, amount: 5000, dueDate: null });
    const goal = (await request(app).post('/api/goals').send({
      name: 'Clear gold loan', kind: 'payoff', targetDate: '2027-12-31', liabilities: [{ key: `manual:${gold.id}`, name: 'Gold Loan', kind: 'loan' }],
    })).body;

    await request(app).put('/api/liabilities/status').send({ key: `manual:${gold.id}`, status: 'closed' });
    const l = (await request(app).get('/api/portfolio/liabilities')).body;
    expect(l).toMatchObject({ total: 380000 + 5000, loansTotal: 380000, manualTotal: 5000 });
    expect(l.items.find((i: { manualId?: number }) => i.manualId === gold.id)).toMatchObject({ status: 'closed', amount: 0, typedAmount: 92000 });
    expect((await request(app).get('/api/dashboard/summary')).body.summary.manualLiabilities).toEqual({ count: 2, total: 5000 });
    const g = (await request(app).get('/api/goals')).body.goals.find((x: { id: number }) => x.id === goal.id);
    expect(g).toMatchObject({ remainingAmount: 0, status: 'achieved' });
    // The amount you typed is untouched.
    expect((await request(app).get('/api/liabilities/manual')).body.liabilities[0].amount).toBe(92000);

    await request(app).put('/api/liabilities/status').send({ key: `manual:${gold.id}`, status: 'active' });
    expect((await request(app).get('/api/portfolio/liabilities')).body).toMatchObject({ total: 380000 + 97000, manualTotal: 97000 });
  });
});
