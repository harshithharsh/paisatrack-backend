import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { availableDebts, computeGoalProgress, overlaps, type Debt, type Goal } from '../src/domain/goals.js';
import type { Holding } from '../src/domain/types.js';
import { MockSource } from '../src/mcp/mockSource.js';
import { MemoryRepository } from '../src/repositories/memoryRepository.js';

const h = (assetType: string, currentValue: number | null, currency = 'INR', id = Math.random().toString(36), assetName = 'x'): Holding => ({
  id, assetName, assetType, symbol: null, broker: null, currency,
  currencyAssumed: false, quantity: null, investedAmount: null, currentValue, profitLoss: null, returnPct: null,
});
const goal = (o: Partial<Goal> = {}): Goal => ({
  id: 1, name: 'Retire', kind: 'save', targetAmount: 1000, targetDate: '2027-01-24', assetTypes: ['EPF', 'NPS'], holdings: [],
  liabilities: [], budgetItemIds: [], rewardIds: [],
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

  it('lists goals in the order the user arranged, with new and unarranged goals after', async () => {
    const { app } = setup();
    const make = async (name: string, targetDate: string) => (await request(app).post('/api/goals').send({ ...body, name, targetDate })).body.id as number;
    const a = await make('A', '2027-01-01');
    const b = await make('B', '2028-01-01');
    const c = await make('C', '2029-01-01');
    const names = async () => (await request(app).get('/api/goals')).body.goals.map((g: { name: string }) => g.name);
    expect(await names()).toEqual(['A', 'B', 'C']); // by target date until arranged

    // Goals left out of the order follow the arranged ones, by target date.
    const partial = await request(app).put('/api/goals/order').send({ ids: [c] });
    expect(partial.status).toBe(200);
    expect(partial.body.goals.map((g: { name: string }) => g.name)).toEqual(['C', 'A', 'B']);

    // Once all are arranged, a new goal goes to the end, whatever its date.
    await request(app).put('/api/goals/order').send({ ids: [c, a, b] });
    await make('D', '2026-12-31');
    expect(await names()).toEqual(['C', 'A', 'B', 'D']);

    expect((await request(app).put('/api/goals/order').send({ ids: [a, 9999] })).status).toBe(404);
    expect((await request(app).put('/api/goals/order').send({ ids: 'nope' })).status).toBe(400);
    expect(await names()).toEqual(['C', 'A', 'B', 'D']);
  });

  it('counts tagged reward points toward a saving goal at their ₹ estimate', async () => {
    const { app } = setup();
    await request(app).post('/api/sync/refresh');
    const miles = (await request(app).post('/api/rewards').send({ name: 'Air India miles', points: 40000, value: 12000 })).body;
    const hotel = (await request(app).post('/api/rewards').send({ name: 'Marriott Bonvoy', points: 9000, value: null })).body;

    // A trip goal can count rewards alone; programs that aren't yours are dropped.
    const made = await request(app).post('/api/goals').send({ name: 'Europe trip', targetAmount: 300000, targetDate: '2027-10-24', rewardIds: [miles.id, hotel.id, 9999] });
    expect(made.status).toBe(201);
    expect(made.body).toMatchObject({ rewardIds: [miles.id, hotel.id], startAmount: 12000 });

    let list = (await request(app).get('/api/goals')).body;
    let trip = list.goals.find((g: { name: string }) => g.name === 'Europe trip');
    expect(trip).toMatchObject({ currentAmount: 12000, rewardsAmount: 12000 });
    expect(trip.rewards).toEqual([
      { id: miles.id, name: 'Air India miles', points: 40000, value: 12000 },
      { id: hotel.id, name: 'Marriott Bonvoy', points: 9000, value: null },
    ]);
    expect(list.availableRewards).toHaveLength(2);

    // A new ₹ estimate on the program moves the goal.
    await request(app).put(`/api/rewards/${hotel.id}`).send({ name: 'Marriott Bonvoy', points: 9000, value: 6000 });
    list = (await request(app).get('/api/goals')).body;
    trip = list.goals.find((g: { name: string }) => g.name === 'Europe trip');
    expect(trip).toMatchObject({ currentAmount: 18000, rewardsAmount: 18000 });

    // Rewards add to the holdings a goal already counts.
    const mixed = (await request(app).post('/api/goals').send({ ...body, name: 'Mixed', rewardIds: [miles.id] })).body;
    const plain = (await request(app).post('/api/goals').send({ ...body, name: 'Plain' })).body;
    list = (await request(app).get('/api/goals')).body;
    const of = (id: number) => list.goals.find((g: { id: number }) => g.id === id);
    expect(of(mixed.id).currentAmount).toBeCloseTo(of(plain.id).currentAmount + 12000, 2);

    expect(of(plain.id).rewards).toEqual([]);

    // An edit that doesn't mention rewards (the web app) keeps them; an empty list removes them.
    const tripBody = { name: 'Europe trip 2027', targetAmount: 300000, targetDate: '2027-10-24' };
    expect((await request(app).put(`/api/goals/${made.body.id}`).send({ ...tripBody, assetTypes: ['Gold'] })).body.rewardIds).toEqual([miles.id, hotel.id]);
    expect((await request(app).put(`/api/goals/${made.body.id}`).send({ ...tripBody, assetTypes: ['Gold'], rewardIds: [] })).body.rewardIds).toEqual([]);
  });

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
    // A paused goal that reached its target can still be closed (and reopened).
    const closedWhilePaused = await request(app).post(`/api/goals/${id}/close`);
    expect(closedWhilePaused.status).toBe(200);
    expect(closedWhilePaused.body.closedAmount).toBe(478375.7);
    await request(app).post(`/api/goals/${id}/reopen`);
    // One that hasn't reached it can't, paused or not.
    await request(app).put(`/api/goals/${id}`).send({ ...body, targetAmount: 900000 });
    expect((await request(app).post(`/api/goals/${id}/close`)).status).toBe(409);
    await request(app).put(`/api/goals/${id}`).send({ ...body, targetAmount: 400000 });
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
      [{ ...body, assetTypes: [] }, /at least one asset type, holding or reward program/],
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

describe('pay-off goals', () => {
  const card = { key: 'indmoney:credit_card:HDFC Regalia', name: 'HDFC Regalia', kind: 'credit_card' as const };
  const loan = { key: 'manual:7', name: 'Gold Loan', kind: 'loan' as const };
  const debt = (l: typeof card | typeof loan, amount: number | null, source: Debt['source'] = 'indmoney'): Debt => ({ ...l, source, amount });
  const payoff = (o: Partial<Goal> = {}) =>
    goal({ kind: 'payoff', name: 'Clear debts', assetTypes: [], liabilities: [card, loan], targetAmount: 100000, startAmount: 0, ...o });

  it('counts what has been paid off against the starting debt', () => {
    const p = computeGoalProgress(payoff(), null, '2026-10-24', [debt(card, 30000), debt(loan, 40000, 'manual')]);
    expect(p).toMatchObject({
      currentAmount: 30000, outstandingAmount: 70000, remainingAmount: 70000, progressPct: 30, monthsLeft: 3,
      monthlyNeeded: 23333.33, status: 'on_track', missingLiabilities: [],
    });
  });

  it('is achieved at ₹0 outstanding, treats a removed debt as cleared, and has no data when every debt is gone', () => {
    expect(computeGoalProgress(payoff(), null, '2026-11-24', [debt(card, 0)]).status).toBe('achieved');
    expect(computeGoalProgress(payoff(), null, '2026-11-24', [debt(card, 0)]).missingLiabilities).toEqual(['Gold Loan']);
    expect(computeGoalProgress(payoff(), null, '2026-11-24', []).status).toBe('no_data');
  });

  it('never shows negative progress when more was borrowed, and falls behind the straight-line pace', () => {
    const p = computeGoalProgress(payoff(), null, '2026-12-24', [debt(card, 90000), debt(loan, 30000, 'manual')]);
    expect(p).toMatchObject({ currentAmount: 0, outstandingAmount: 120000, remainingAmount: 120000, status: 'behind' });
  });

  it('lists INDmoney loans by kind and name and manual ones by id, skipping INDmoney cards and manual copies', () => {
    const d = availableDebts(
      [
        { kind: 'loan', name: 'Home Loan', amount: 900000 },
        { kind: 'credit_card', name: 'HDFC Regalia', amount: 5000 },
        { kind: 'loan', name: 'Gold Loan', amount: 1, source: 'manual' },
      ],
      [{ id: 7, name: 'Gold Loan', kind: 'loan', amount: 40000 }],
    );
    expect(d.map((x) => [x.key, x.amount])).toEqual([['indmoney:loan:Home Loan', 900000], ['manual:7', 40000]]);
  });
});

describe('pay-off goals API', () => {
  const setup = () => {
    const repo = new MemoryRepository();
    const { app } = createApp(loadConfig({ INDMONEY_MODE: 'mock' } as NodeJS.ProcessEnv), repo, new MockSource());
    return { app, repo };
  };

  it('starts the target at what the linked debts owe, tracks payments, and shows the linked Budget lines', async () => {
    const { app, repo } = setup();
    const loan = await repo.forUser(1).createManualLiability({ name: 'Car loan', kind: 'loan', lender: null, amount: 120000, dueDate: null });
    const other = await repo.forUser(1).createManualLiability({ name: 'Watch', kind: 'other', lender: null, amount: 30000, dueDate: null });
    const emi = await repo.forUser(1).createBudgetCategory({ name: 'Debt Repayment / EMI', kind: 'expense' });
    await repo.forUser(1).createBudgetItem(emi.id, { name: 'Car EMI', planned: 10000, note: null }, null);
    const { items, categories } = await repo.forUser(1).getBudgetPlan();
    await repo.forUser(1).createBudgetTransaction({
      date: new Date().toLocaleDateString('en-CA'), amount: 10000, categoryId: categories[0].id, itemId: items[0].id, account: null, description: null,
      currency: 'INR', foreignAmount: null, fxRate: null,
    });

    const listed = (await request(app).get('/api/goals')).body;
    expect(listed.availableLiabilities.map((d: { key: string }) => d.key)).toEqual(expect.arrayContaining([`manual:${loan.id}`, `manual:${other.id}`]));
    expect(listed.availableBudgetLines).toEqual([{ id: items[0].id, name: 'Car EMI', planned: 10000, category: 'Debt Repayment / EMI', kind: 'expense' }]);

    const created = await request(app).post('/api/goals').send({
      name: 'Clear car loan', kind: 'payoff', targetDate: '2099-12-31', budgetItemIds: [items[0].id],
      liabilities: [{ key: `manual:${loan.id}`, name: 'Car loan', kind: 'loan' }],
    });
    expect(created.status).toBe(201);
    expect(created.body).toMatchObject({ kind: 'payoff', targetAmount: 120000, startAmount: 0, assetTypes: [] });

    await repo.forUser(1).updateManualLiability(loan.id, { name: 'Car loan', kind: 'loan', lender: null, amount: 90000, dueDate: null });
    const g = (await request(app).get('/api/goals')).body.goals.find((x: { id: number }) => x.id === created.body.id);
    expect(g).toMatchObject({ currentAmount: 30000, outstandingAmount: 90000, progressPct: 25 });
    expect(g.budget).toEqual({ lines: [{ id: items[0].id, name: 'Car EMI', planned: 10000, paidThisMonth: 10000 }], planned: 10000, paidThisMonth: 10000 });
    // Each month's payments on the linked line, from the start month to this one.
    expect(g.payments.at(-1)).toMatchObject({ paid: 10000 });
    expect(g.payments.reduce((a: number, m: { paid: number }) => a + m.paid, 0)).toBe(10000);

    // Renaming keeps the starting target; changing the debts restarts it from what they owe now.
    const renamed = await request(app).put(`/api/goals/${created.body.id}`).send({ ...created.body, name: 'Car loan gone' });
    expect(renamed.body).toMatchObject({ name: 'Car loan gone', targetAmount: 120000 });
    const relinked = await request(app).put(`/api/goals/${created.body.id}`).send({
      ...created.body, liabilities: [...created.body.liabilities, { key: `manual:${other.id}`, name: 'Watch', kind: 'other' }],
    });
    expect(relinked.body).toMatchObject({ targetAmount: 120000, startAmount: 0 });
  });

  it('rejects pay-off goals with no debts or nothing owed', async () => {
    const { app, repo } = setup();
    const paid = await repo.forUser(1).createManualLiability({ name: 'Paid', kind: 'loan', lender: null, amount: 0, dueDate: null });
    expect((await request(app).post('/api/goals').send({ name: 'x', kind: 'payoff', targetDate: '2099-01-01', liabilities: [] })).status).toBe(400);
    const none = await request(app).post('/api/goals').send({
      name: 'x', kind: 'payoff', targetDate: '2099-01-01', liabilities: [{ key: `manual:${paid.id}`, name: 'Paid', kind: 'loan' }],
    });
    expect(none.status).toBe(400);
    expect(none.body.error.message).toMatch(/nothing outstanding/);
  });
});

describe('goals for money to receive', () => {
  it('counts what came in on the linked income line, month by month, and leaves coming months blank', async () => {
    const { app } = createApp(loadConfig({ INDMONEY_MODE: 'mock' } as NodeJS.ProcessEnv), new MemoryRepository(), new MockSource(), { today: () => '2026-11-15' });
    const cat = (await request(app).post('/api/budget/categories').send({ name: 'Repayments', kind: 'income' })).body;
    const line = (await request(app).post('/api/budget/items').send({ categoryId: cat.id, name: 'Anju', planned: 5000, fromMonth: '2026-01' })).body;
    await request(app).post('/api/budget/transactions').send({ date: '2026-11-04', amount: 5000, categoryId: cat.id, itemId: line.id, account: { kind: 'cash', name: 'Cash' }, description: 'Anju' });
    // Earlier months don't count: the goal starts this month.
    await request(app).post('/api/budget/transactions').send({ date: '2026-10-04', amount: 5000, categoryId: cat.id, itemId: line.id, account: { kind: 'cash', name: 'Cash' }, description: 'Anju' });

    const noLine = await request(app).post('/api/goals').send({ name: 'Anju', kind: 'receive', targetAmount: 50000, targetDate: '2027-08-31' });
    expect(noLine.status).toBe(400);

    const made = await request(app).post('/api/goals').send({ name: 'Anju debt repay', kind: 'receive', targetAmount: 50000, targetDate: '2027-08-31', budgetItemIds: [line.id] });
    expect(made.status).toBe(201);
    expect(made.body).toMatchObject({ kind: 'receive', startDate: '2026-11-01', startAmount: 0, assetTypes: [], liabilities: [] });

    const g = (await request(app).get('/api/goals')).body.goals[0];
    expect(g).toMatchObject({ currentAmount: 5000, progressPct: 10, remainingAmount: 45000, status: 'on_track' });
    expect(g.schedule).toHaveLength(10);
    expect(g.schedule[0]).toEqual({ month: '2026-11', planned: 5000, received: 5000 });
    expect(g.schedule[1]).toEqual({ month: '2026-12', planned: 5000, received: null });
    expect(g.schedule[9]).toEqual({ month: '2027-08', planned: 5000, received: null });
    expect(g.budget).toMatchObject({ planned: 5000, paidThisMonth: 5000 });
  });
});
