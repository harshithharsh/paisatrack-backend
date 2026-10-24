import { describe, expect, it } from 'vitest';
import { computeAllocation, computeProfitLoss, computeReturnPct, computeSummary } from '../src/domain/calculations.js';
import { safePct, toNumber } from '../src/domain/numbers.js';
import type { Holding } from '../src/domain/types.js';

const h = (o: Partial<Holding>): Holding => ({
  id: Math.random().toString(36), assetName: 'X', assetType: 'Stocks', symbol: null, broker: null,
  currency: 'INR', currencyAssumed: false, quantity: 1, investedAmount: 100, currentValue: 110,
  profitLoss: null, returnPct: null, ...o,
});

describe('toNumber', () => {
  it('parses Indian-formatted strings and percentages', () => {
    expect(toNumber('₹1,23,456.78')).toBe(123456.78);
    expect(toNumber('-12.5%')).toBe(-12.5);
    expect(toNumber('Rs. 500')).toBe(500);
    expect(toNumber({ value: '42' })).toBe(42);
  });
  it('returns null for missing markers', () => {
    for (const v of ['unknown', 'NA', '-', '', null, undefined, NaN, 'abc']) expect(toNumber(v)).toBeNull();
  });
});

describe('P&L and return', () => {
  it('computes P&L = current − invested', () => {
    expect(computeProfitLoss(150, 100)).toBe(50);
    expect(computeProfitLoss(null, 100)).toBeNull();
  });
  it('guards zero and missing denominators', () => {
    expect(computeReturnPct(50, 100)).toBe(50);
    expect(computeReturnPct(50, 0)).toBeNull();
    expect(computeReturnPct(50, null)).toBeNull();
    expect(safePct(1, -5)).toBeNull();
  });
});

describe('computeSummary', () => {
  it('only uses holdings with cost basis for invested and P&L', () => {
    const s = computeSummary([
      h({ investedAmount: 100, currentValue: 120 }),
      h({ investedAmount: null, currentValue: 500 }),
    ]);
    expect(s.totalCurrentValue).toBe(620);
    expect(s.totalInvested).toBe(100);
    expect(s.totalProfitLoss).toBe(20);
    expect(s.returnPct).toBe(20);
    expect(s.coverage).toEqual({ withCurrentValue: 2, withCostBasis: 1, excludedOtherCurrency: 0 });
  });

  it('excludes non-INR holdings from INR totals', () => {
    const s = computeSummary([h({ currentValue: 100, investedAmount: 90 }), h({ currency: 'USD', currentValue: 999 })]);
    expect(s.totalCurrentValue).toBe(100);
    expect(s.coverage.excludedOtherCurrency).toBe(1);
  });

  it('reports everything as unavailable when nothing is valued', () => {
    const s = computeSummary([h({ currentValue: null, investedAmount: null })]);
    expect(s.totalCurrentValue).toBeNull();
    expect(s.totalInvested).toBeNull();
    expect(s.totalProfitLoss).toBeNull();
    expect(s.returnPct).toBeNull();
  });

  it('never invents net worth; passes through only reported values', () => {
    expect(computeSummary([h({})]).netWorth).toBeNull();
    expect(computeSummary([h({})], { netWorth: 1000, liabilities: null }).netWorth).toEqual({
      value: 1000, source: 'reported_by_indmoney',
    });
  });
});

describe('computeAllocation', () => {
  it('splits by asset type as share of total supported value', () => {
    const a = computeAllocation([
      h({ assetType: 'Stocks', currentValue: 300 }),
      h({ assetType: 'Gold', currentValue: 100 }),
      h({ assetType: 'Gold', currentValue: null }),
      h({ assetType: 'US', currency: 'USD', currentValue: 1000 }),
    ]);
    expect(a).toEqual([
      { assetType: 'Stocks', currentValue: 300, percentage: 75, holdingsCount: 1 },
      { assetType: 'Gold', currentValue: 100, percentage: 25, holdingsCount: 1 },
    ]);
  });
  it('returns empty for zero total', () => {
    expect(computeAllocation([h({ currentValue: 0 })])).toEqual([]);
  });
});

describe('day change', () => {
  it('sums reported day change and computes % against yesterday\'s value', () => {
    const s = computeSummary([
      h({ currentValue: 1100, dayChange: 100 }),
      h({ currentValue: 500, dayChange: -50 }),
      h({ currentValue: 300, dayChange: null }),
    ]);
    expect(s.dayChange).toBe(50);
    // yesterday = (1100-100) + (500+50) = 1550
    expect(s.dayChangePct).toBeCloseTo(3.23, 2);
    expect(s.dayChangeCoverage).toBe(2);
    expect(computeSummary([h({ dayChange: null })]).dayChange).toBeNull();
  });
});

describe('financial-assets totals', () => {
  it('leave out real estate and vehicles, so one property does not dominate the return', () => {
    const s = computeSummary([
      h({ assetType: 'Real Estate', investedAmount: 175000, currentValue: 80000000 }),
      h({ assetType: 'Vehicles', investedAmount: 400000, currentValue: 400000 }),
      h({ assetType: 'Gold', investedAmount: 100000, currentValue: 130000 }),
      h({ assetType: 'Indian Stocks', investedAmount: null, currentValue: 50000 }),
    ]);
    expect(s.returnPct).toBeGreaterThan(10000);
    expect(s.financial).toEqual({
      totalCurrentValue: 180000, totalInvested: 100000, totalProfitLoss: 30000, returnPct: 30,
      withCurrentValue: 2, withCostBasis: 1,
    });
    expect(computeSummary([h({ assetType: 'Real Estate' })]).financial).toBeNull();
  });
});
