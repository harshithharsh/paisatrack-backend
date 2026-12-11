import { describe, expect, it } from 'vitest';
import { MemoryRepository } from '../src/repositories/memoryRepository.js';
import { goalsRouter } from '../src/routes/goals.js';
import { paymentsFor } from '../src/services/goalReceipts.js';

/**
 * Pay-off goals count payments recorded on their linked Budget lines, as well as the debt coming down.
 * The larger of the two counts, so a payment is never counted twice.
 */
const TODAY = '2026-11-20';

async function setup(debtAmount = 92000) {
  const repo = new MemoryRepository().forUser(1);
  const goals = goalsRouter({ dataSource: 'mock', today: () => TODAY }).writer;
  const debt = await repo.createManualLiability({ name: 'Gold Loan', kind: 'loan', lender: null, amount: debtAmount, dueDate: null });
  const emi = await repo.createBudgetCategory({ name: 'Debt Repayment / EMI', kind: 'expense' });
  await repo.createBudgetItem(emi.id, { name: 'Gold loan', planned: 92000, note: null }, null);
  await repo.createBudgetItem(emi.id, { name: 'Other EMI', planned: 5000, note: null }, null);
  const { categories, items } = await repo.getBudgetPlan();
  const pay = (date: string, amount: number, line = items[0].id) => repo.createBudgetTransaction({
    date, amount, categoryId: categories[0].id, itemId: line, account: { kind: 'bank', name: 'SBI' },
    description: null, currency: 'INR', foreignAmount: null, fxRate: null,
  });
  const made = await goals.create(repo, {
    name: 'Gold Loan', kind: 'payoff', targetDate: '2027-03-31', budgetItemIds: [items[0].id],
    liabilities: [{ key: `manual:${debt.id}`, name: 'Gold Loan', kind: 'loan' }],
  });
  if (!made.ok) throw new Error(made.message);
  const progress = async () => {
    const list = (await goals.list(repo)) as { goals: { id: number; status: string; currentAmount: number | null; remainingAmount: number | null; progressPct: number | null; outstandingAmount: number | null }[] };
    return list.goals.find((g) => g.id === made.goal.id)!;
  };
  return { repo, goals, goal: made.goal, debt, items, pay, progress };
}

describe('pay-off goals count payments on their linked Budget lines', () => {
  it('a payment on the linked line moves the goal even when the debt was not edited', async () => {
    const s = await setup();
    expect(await s.progress()).toMatchObject({ currentAmount: 0, remainingAmount: 92000 });
    await s.pay('2026-11-20', 30000);
    expect(await s.progress()).toMatchObject({ currentAmount: 30000, remainingAmount: 62000, progressPct: 32.61, outstandingAmount: 92000 });
  });

  it('paying more than the target (interest, charges) shows the full amount and achieves the goal', async () => {
    const s = await setup();
    await s.pay('2026-11-20', 96725);
    expect(await s.progress()).toMatchObject({ status: 'achieved', currentAmount: 96725, remainingAmount: 0, progressPct: 105.14 });
    // And it can be closed, keeping the full amount paid.
    const closed = await s.goals.close(s.repo, s.goal.id);
    expect(closed).toMatchObject({ ok: true, goal: { closedAmount: 96725 } });
  });

  it('counts a payment once when the debt was also lowered by hand', async () => {
    const s = await setup();
    await s.pay('2026-11-20', 10000);
    await s.repo.updateManualLiability(s.debt.id, { name: 'Gold Loan', kind: 'loan', lender: null, amount: 82000, dueDate: null });
    expect(await s.progress()).toMatchObject({ currentAmount: 10000, remainingAmount: 82000 });
  });

  it('uses the debt when it came down by more than the payments recorded', async () => {
    const s = await setup();
    await s.pay('2026-11-20', 5000);
    await s.repo.updateManualLiability(s.debt.id, { name: 'Gold Loan', kind: 'loan', lender: null, amount: 52000, dueDate: null });
    expect(await s.progress()).toMatchObject({ currentAmount: 40000, remainingAmount: 52000 });
  });

  it('counts only the linked lines, from the day the goal started up to today', async () => {
    const s = await setup();
    const start = s.goal.startDate;
    expect(start).toBe(TODAY);
    await s.pay('2026-11-19', 1000); // the day before the goal started
    await s.pay('2026-11-20', 2000, s.items[1].id); // another line
    await s.pay('2026-12-05', 4000); // dated after today
    await s.pay('2026-11-20', 8000);
    expect(await paymentsFor(s.repo, s.goal, TODAY)).toBe(8000);
    expect(await paymentsFor(s.repo, { ...s.goal, budgetItemIds: [] }, TODAY)).toBeNull();
  });
});
