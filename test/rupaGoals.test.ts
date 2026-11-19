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
