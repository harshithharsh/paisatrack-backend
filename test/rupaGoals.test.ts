import { describe, expect, it } from 'vitest';
import { MemoryRepository } from '../src/repositories/memoryRepository.js';
import type { BudgetRouter } from '../src/routes/budget.js';
import { goalsRouter } from '../src/routes/goals.js';
import { callTool, toolbox, TOOLS, type AssistantChange } from '../src/services/assistant.js';

const setup = () => {
  const repo = new MemoryRepository().forUser(2);
  const changes: AssistantChange[] = [];
  const goals = goalsRouter({ dataSource: 'mock', today: () => '2026-11-19' }).writer;
  return { repo, changes, goals, run: toolbox(repo, {} as BudgetRouter, changes, undefined, goals) };
};

describe('Rupa creates and edits goals', () => {
  it('offers the goal tools', () => {
    expect(TOOLS.map((t) => t.name)).toEqual(expect.arrayContaining(['get_goals', 'add_goal', 'update_goal']));
  });

  it('adds a saving goal with an Undo that deletes it', async () => {
    const { changes, run, repo } = setup();
    await repo.createManualInvestment({ name: 'Index fund', assetType: 'Mutual Funds', quantity: null, investedAmount: 50000, currentValue: 60000 });
    const made = await callTool(run, 'add_goal', { name: 'Emergency fund', kind: 'save', target_amount: 300000, target_date: '2027-12-31', asset_types: ['Mutual Funds'] });
    expect(made.isError, String(made.result)).toBe(false);
    const goal = made.result as { id: number; startAmount: number };
    expect(goal.startAmount).toBe(60000);
    expect(changes[0]).toMatchObject({ summary: 'Added goal “Emergency fund” · ₹3,00,000 by 2027-12-31', undo: { method: 'DELETE', path: `/goals/${goal.id}` } });
    const listed = (await callTool(run, 'get_goals', {})).result as { goals: { id: number; name: string }[] };
    expect(listed.goals.map((g) => g.name)).toEqual(['Emergency fund']);
  });

  it('changes only what is sent, and its Undo puts the old settings back', async () => {
    const { changes, run, repo, goals } = setup();
    const made = await callTool(run, 'add_goal', { name: 'Trip', kind: 'save', target_amount: 100000, target_date: '2027-06-30', asset_types: ['Mutual Funds'] });
    const id = (made.result as { id: number }).id;
    const changed = await callTool(run, 'update_goal', { id, target_amount: 150000 });
    expect(changed.isError, String(changed.result)).toBe(false);
    const after = (await repo.listGoals())[0];
    expect(after).toMatchObject({ name: 'Trip', targetAmount: 150000, targetDate: '2027-06-30', assetTypes: ['Mutual Funds'] });
    const undo = changes[1].undo!;
    expect(undo).toMatchObject({ method: 'PUT', path: `/goals/${id}`, body: { targetAmount: 100000, name: 'Trip' } });
    expect((await goals.update(repo, id, undo.body)).ok).toBe(true);
    expect((await repo.listGoals())[0].targetAmount).toBe(100000);
  });

  it('returns fixable errors for a bad goal or an unknown id', async () => {
    const { run } = setup();
    expect((await callTool(run, 'add_goal', { name: 'X', kind: 'save', target_amount: 1000, target_date: '2027-01-01' })).isError).toBe(true);
    expect((await callTool(run, 'update_goal', { id: 999, name: 'Y' })).isError).toBe(true);
    expect((await callTool(run, 'add_goal', { name: 'Car loan', kind: 'payoff', target_date: '2027-01-01', liability_keys: ['manual:42'] })).isError).toBe(true);
  });
});

describe('Rupa closes goals', () => {
  /** A saving goal of `target` counting a ₹60,000 fund. */
  const savingGoal = async (s: ReturnType<typeof setup>, target: number) => {
    await s.repo.createManualInvestment({ name: 'Index fund', assetType: 'Mutual Funds', quantity: null, investedAmount: 50000, currentValue: 60000 });
    const made = await callTool(s.run, 'add_goal', { name: 'Emergency fund', kind: 'save', target_amount: target, target_date: '2027-12-31', asset_types: ['Mutual Funds'] });
    s.changes.length = 0;
    return (made.result as { id: number }).id;
  };

  it('offers close_goal', () => {
    expect(TOOLS.map((t) => t.name)).toContain('close_goal');
  });

  it('closes an achieved goal at its final amount, with an Undo that reopens it', async () => {
    const s = setup();
    // Started at ₹60,000 toward ₹50,000, so it counts from a start of ₹60,000: raise the fund to reach the target.
    const id = await savingGoal(s, 50000);
    const fund = (await s.repo.listManualInvestments())[0];
    await s.repo.updateManualInvestment(fund.id, { ...fund, currentValue: 120000 });
    const closed = await callTool(s.run, 'close_goal', { id });
    expect(closed.isError, String(closed.result)).toBe(false);
    expect((await s.repo.listGoals())[0]).toMatchObject({ id, closedAmount: expect.any(Number) });
    expect((await s.repo.listGoals())[0].closedAt).not.toBeNull();
    expect(s.changes).toEqual([{ summary: expect.stringMatching(/^Closed goal “Emergency fund” at ₹/), undo: { method: 'POST', path: `/goals/${id}/reopen` } }]);
    // Closing it again is refused.
    const again = await callTool(s.run, 'close_goal', { id });
    expect(again).toMatchObject({ isError: true, result: 'This goal is already closed.' });
  });

  it('refuses a goal that is not achieved yet, and changes nothing', async () => {
    const s = setup();
    const id = await savingGoal(s, 900000);
    const res = await callTool(s.run, 'close_goal', { id });
    expect(res).toMatchObject({ isError: true, result: expect.stringMatching(/^Only an achieved goal can be closed/) });
    expect((await s.repo.listGoals())[0].closedAt).toBeNull();
    expect(s.changes).toEqual([]);
  });

  it('cannot close an unknown goal or someone else’s', async () => {
    const root = new MemoryRepository();
    const goals = goalsRouter({ dataSource: 'mock', today: () => '2026-11-19' }).writer;
    const mine = toolbox(root.forUser(2), {} as BudgetRouter, [], undefined, goals);
    const theirs = toolbox(root.forUser(3), {} as BudgetRouter, [], undefined, goals);
    await root.forUser(3).createManualInvestment({ name: 'Gold', assetType: 'Gold', quantity: null, investedAmount: 1, currentValue: 100 });
    const made = await callTool(theirs, 'add_goal', { name: 'Theirs', kind: 'save', target_amount: 50, target_date: '2027-12-31', asset_types: ['Gold'] });
    const id = (made.result as { id: number }).id;
    expect(await callTool(mine, 'close_goal', { id })).toMatchObject({ isError: true, result: 'Goal not found' });
    expect(await callTool(mine, 'close_goal', { id: 999 })).toMatchObject({ isError: true, result: 'Goal not found' });
    expect((await root.forUser(3).listGoals())[0].closedAt).toBeNull();
  });

  it('closes a money-to-receive goal once the money has come in on its Budget line', async () => {
    const s = setup();
    const repayments = await s.repo.createBudgetCategory({ name: 'Repayments', kind: 'income' });
    await s.repo.createBudgetItem(repayments.id, { name: 'Ravi', planned: 0, note: null }, null);
    const { categories, items } = await s.repo.getBudgetPlan();
    const made = await callTool(s.run, 'add_goal', { name: 'Ravi pays back', kind: 'receive', target_amount: 10000, target_date: '2027-03-31', budget_line_ids: [items[0].id] });
    expect(made.isError, String(made.result)).toBe(false);
    const id = (made.result as { id: number }).id;
    expect((await callTool(s.run, 'close_goal', { id })).isError).toBe(true);
    await s.repo.createBudgetTransaction({
      date: '2026-11-10', amount: 10000, categoryId: categories[0].id, itemId: items[0].id, account: { kind: 'cash', name: 'Cash' },
      description: null, currency: 'INR', foreignAmount: null, fxRate: null,
    });
    const closed = await callTool(s.run, 'close_goal', { id });
    expect(closed.isError, String(closed.result)).toBe(false);
    expect((await s.repo.listGoals())[0]).toMatchObject({ closedAmount: 10000 });
  });
});
