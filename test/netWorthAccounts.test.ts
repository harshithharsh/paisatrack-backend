import { describe, expect, it } from 'vitest';
import { MemoryRepository } from '../src/repositories/memoryRepository.js';
import { portfolioView } from '../src/services/portfolioView.js';

describe('net worth includes bank, cash and wallet balances', () => {
  it('adds typed balances (and what was recorded since), not credit cards or blank balances', async () => {
    const repo = new MemoryRepository().forUser(2);
    await repo.createManualInvestment({ name: 'Index fund', assetType: 'Mutual Funds', quantity: null, investedAmount: 80000, currentValue: 100000 });
    await repo.createBudgetAccount({ kind: 'bank', name: 'HDFC Bank', balance: 50000, currency: 'INR' });
    await repo.createBudgetAccount({ kind: 'bank', name: 'Punjab National Bank', balance: 8000, currency: 'INR' });
    await repo.createBudgetAccount({ kind: 'cash', name: 'Cash', balance: 2000, currency: 'INR' });
    await repo.createBudgetAccount({ kind: 'bank', name: 'Union Bank', balance: null, currency: 'INR' });
    await repo.createBudgetAccount({ kind: 'credit_card', name: 'Some card', balance: 3000, currency: 'INR' });

    const { summary } = await portfolioView(repo, 'mock');
    expect(summary.accounts).toEqual({ count: 3, total: 60000 });
    expect(summary.netWorth).toMatchObject({ value: 160000, assets: 160000, liabilities: 0, source: 'paisatrack' });
  });

  it('gives a net worth from balances alone when there are no investments', async () => {
    const repo = new MemoryRepository().forUser(2);
    await repo.createBudgetAccount({ kind: 'cash', name: 'Cash', balance: 1500, currency: 'INR' });
    expect((await portfolioView(repo, 'mock')).summary.netWorth?.value).toBe(1500);
  });

  it('leaves net worth as before when no balance is typed', async () => {
    const repo = new MemoryRepository().forUser(2);
    await repo.createManualInvestment({ name: 'FD', assetType: 'Fixed Deposits', quantity: null, investedAmount: 10000, currentValue: 10000 });
    await repo.createBudgetAccount({ kind: 'cash', name: 'Cash', balance: null, currency: 'INR' });
    const { summary } = await portfolioView(repo, 'mock');
    expect(summary.accounts).toBeUndefined();
    expect(summary.netWorth?.value).toBe(10000);
  });
});
