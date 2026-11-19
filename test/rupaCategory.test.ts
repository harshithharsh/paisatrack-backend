import { describe, expect, it } from 'vitest';
import { MemoryRepository } from '../src/repositories/memoryRepository.js';
import type { BudgetRouter } from '../src/routes/budget.js';
import { callTool, toolbox, TOOLS, type AssistantChange } from '../src/services/assistant.js';

describe('Rupa creates budget categories', () => {
  const setup = () => {
    const repo = new MemoryRepository().forUser(2);
    const changes: AssistantChange[] = [];
    return { repo, changes, run: toolbox(repo, {} as BudgetRouter, changes) };
  };

  it('is offered as a tool', () => {
    expect(TOOLS.map((t) => t.name)).toContain('add_budget_category');
  });

  it('creates the category, records an Undo, and lines can go into it', async () => {
    const { repo, changes, run } = setup();
    const made = await callTool(run, 'add_budget_category', { name: 'Housing', kind: 'expense' });
    expect(made.isError).toBe(false);
    const id = (made.result as { id: number }).id;
    expect(changes[0]).toMatchObject({ summary: 'Added expense category “Housing”', undo: { method: 'DELETE', path: `/budget/categories/${id}` } });
    expect((await callTool(run, 'add_budget_line', { category_id: id, name: 'Rent', planned: 12000 })).isError).toBe(false);
    const plan = await repo.getBudgetPlan();
    expect(plan.categories.map((c) => c.name)).toContain('Housing');
  });

  it('refuses a duplicate name and a bad kind as errors Rupa can fix', async () => {
    const { run } = setup();
    await callTool(run, 'add_budget_category', { name: 'Salary', kind: 'income' });
    expect((await callTool(run, 'add_budget_category', { name: 'Salary', kind: 'income' })).isError).toBe(true);
    expect((await callTool(run, 'add_budget_category', { name: 'Gifts', kind: 'savings' })).isError).toBe(true);
  });
});
