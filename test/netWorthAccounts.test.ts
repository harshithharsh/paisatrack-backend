import { describe, expect, it } from 'vitest';
import { MemoryRepository } from '../src/repositories/memoryRepository.js';
import { portfolioView } from '../src/services/portfolioView.js';

describe('net worth includes bank, cash and wallet balances', () => {
  it('counts banks as Savings Accounts holdings, cash as money on hand, and cards as debts', async () => {
    const repo = new MemoryRepository().forUser(2);
    await repo.createManualInvestment({ name: 'Index fund', assetType: 'Mutual Funds', quantity: null, investedAmount: 80000, currentValue: 100000 });
    await repo.createBudgetAccount({ kind: 'bank', name: 'HDFC Bank', balance: 50000, currency: 'INR' });
    await repo.createBudgetAccount({ kind: 'bank', name: 'Punjab National Bank', balance: 8000, currency: 'INR' });
    await repo.createBudgetAccount({ kind: 'cash', name: 'Cash', balance: 2000, currency: 'INR' });
    await repo.createBudgetAccount({ kind: 'bank', name: 'Union Bank', balance: null, currency: 'INR' });
    await repo.createBudgetAccount({ kind: 'credit_card', name: 'Some card', balance: 3000, currency: 'INR' });

    const { summary, holdings } = await portfolioView(repo, 'mock');
    const banks = holdings.filter((h) => h.source === 'budget');
    expect(banks.map((h) => [h.assetName, h.assetType, h.currentValue])).toEqual([
      ['HDFC Bank', 'Savings Accounts', 50000],
      ['Punjab National Bank', 'Savings Accounts', 8000],
    ]);
    expect(summary.accounts).toEqual({ count: 1, total: 2000 });
    expect(summary.budgetCards).toEqual({ count: 1, total: 3000 });
    expect(summary.netWorth).toMatchObject({ value: 157000, assets: 160000, liabilities: 3000, source: 'paisatrack' });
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
