import { describe, expect, it } from 'vitest';
import { MemoryRepository } from '../src/repositories/memoryRepository.js';
import type { BudgetRouter } from '../src/routes/budget.js';
import { callTool, toolbox, TOOLS, type AssistantChange } from '../src/services/assistant.js';
import type { PriceService } from '../src/services/prices.js';

const prices: PriceService = {
  search: async (q) => (/nifty/i.test(q) ? [{ kind: 'mf', ref: '120716', name: 'UTI Nifty 50 Index Fund - Direct Growth', market: 'Mutual fund' }] : []),
  quote: async () => ({ price: 170, prevClose: 168, at: '2026-11-19T10:00:00.000Z' }) as never,
};
const setup = () => {
  const repo = new MemoryRepository().forUser(2);
  const changes: AssistantChange[] = [];
  return { repo, changes, run: toolbox(repo, {} as BudgetRouter, changes, undefined, undefined, prices) };
};

describe('Rupa adds holdings by hand', () => {
  it('offers the holding tools', () => {
    expect(TOOLS.map((t) => t.name)).toEqual(expect.arrayContaining(['list_investments', 'find_stock_or_fund', 'add_investment', 'update_investment']));
  });

  it('adds an unlinked holding with an Undo, and lists it', async () => {
    const { run, changes } = setup();
    const made = await callTool(run, 'add_investment', { name: 'SBI FD', asset_type: 'Fixed Deposits', invested_amount: 100000, current_value: 104500 });
    expect(made.isError, String(made.result)).toBe(false);
    const id = (made.result as { id: number }).id;
    expect(changes[0]).toMatchObject({ summary: 'Added holding “SBI FD” · Fixed Deposits · ₹1,04,500', undo: { method: 'DELETE', path: `/investments/manual/${id}` } });
    const listed = (await callTool(run, 'list_investments', {})).result as { investments: { name: string }[] };
    expect(listed.investments.map((m) => m.name)).toEqual(['SBI FD']);
  });

  it('finds a fund and links it; a link needs units', async () => {
    const { run } = setup();
    const found = (await callTool(run, 'find_stock_or_fund', { query: 'nifty 50 index' })).result as { matches: { ref: string }[] };
    expect(found.matches[0].ref).toBe('120716');
    const noUnits = await callTool(run, 'add_investment', { name: 'UTI Nifty 50', asset_type: 'Mutual Funds', current_value: 50000, price_kind: 'mf', price_ref: '120716' });
    expect(noUnits.isError).toBe(true);
    const linked = await callTool(run, 'add_investment', { name: 'UTI Nifty 50', asset_type: 'Mutual Funds', units: 300, invested_amount: 45000, current_value: 50000, price_kind: 'mf', price_ref: '120716' });
    expect(linked.isError, String(linked.result)).toBe(false);
    expect(linked.result).toMatchObject({ priceKind: 'mf', priceRef: '120716', quantity: 300 });
  });

  it('changes only what is sent, with an Undo holding the old figures', async () => {
    const { run, changes, repo } = setup();
    const id = ((await callTool(run, 'add_investment', { name: 'Gold coins', asset_type: 'Gold', invested_amount: 60000, current_value: 75000 })).result as { id: number }).id;
    expect((await callTool(run, 'update_investment', { id, current_value: 80000 })).isError).toBe(false);
    expect((await repo.listManualInvestments())[0]).toMatchObject({ name: 'Gold coins', investedAmount: 60000, currentValue: 80000 });
    expect(changes[1].undo).toMatchObject({ method: 'PUT', path: `/investments/manual/${id}`, body: { currentValue: 75000, investedAmount: 60000 } });
    expect((await callTool(run, 'update_investment', { id: 999, current_value: 1 })).isError).toBe(true);
  });
});
