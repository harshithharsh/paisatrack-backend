import { round, safePct } from './numbers.js';
import type { AllocationSlice, FinancialTotals, Holding, PortfolioSummary } from './types.js';

export function computeProfitLoss(current: number | null, invested: number | null): number | null {
  if (current === null || invested === null) return null;
  return round(current - invested, 2);
}

export function computeReturnPct(profitLoss: number | null, invested: number | null): number | null {
  return safePct(profitLoss, invested);
}

const isInr = (h: Holding) => h.currency === 'INR';

/** Physical assets left out of "financial assets" figures (same rule as the dashboard switches). */
export const PHYSICAL_ASSET_TYPES = new Set(['Real Estate', 'Vehicles', 'Watches']);

/** Value, cost and absolute return over the INR holdings given; cost-based figures cover only holdings with a cost. */
export function computeTotals(holdings: Holding[]): FinancialTotals {
  const withCurrent = holdings.filter((h) => isInr(h) && h.currentValue !== null);
  const covered = withCurrent.filter((h) => h.investedAmount !== null);
  const sum = (xs: number[]) => round(xs.reduce((a, b) => a + b, 0), 2);
  const totalCurrentValue = withCurrent.length ? sum(withCurrent.map((h) => h.currentValue!)) : null;
  const totalInvested = covered.length ? sum(covered.map((h) => h.investedAmount!)) : null;
  const coveredCurrent = covered.length ? sum(covered.map((h) => h.currentValue!)) : null;
  const totalProfitLoss = computeProfitLoss(coveredCurrent, totalInvested);
  return {
    totalCurrentValue,
    totalInvested,
    totalProfitLoss,
    returnPct: computeReturnPct(totalProfitLoss, totalInvested),
    withCurrentValue: withCurrent.length,
    withCostBasis: covered.length,
  };
}

export function computeSummary(
  holdings: Holding[],
  reported: { netWorth: number | null; liabilities: number | null } = { netWorth: null, liabilities: null },
): PortfolioSummary {
  const inr = holdings.filter(isInr);
  const withCurrent = inr.filter((h) => h.currentValue !== null);
  const covered = withCurrent.filter((h) => h.investedAmount !== null);

  const sum = (xs: number[]) => round(xs.reduce((a, b) => a + b, 0), 2);
  const totalCurrentValue = withCurrent.length ? sum(withCurrent.map((h) => h.currentValue!)) : null;
  const totalInvested = covered.length ? sum(covered.map((h) => h.investedAmount!)) : null;
  const coveredCurrent = covered.length ? sum(covered.map((h) => h.currentValue!)) : null;
  const totalProfitLoss = computeProfitLoss(coveredCurrent, totalInvested);

  // Day change only over holdings that report it; yesterday's value = today's − change.
  const withDay = withCurrent.filter((h) => h.dayChange !== null && h.dayChange !== undefined);
  const dayChange = withDay.length ? sum(withDay.map((h) => h.dayChange!)) : null;
  const yesterday = withDay.length ? sum(withDay.map((h) => h.currentValue! - h.dayChange!)) : null;

  const financialHoldings = holdings.filter((h) => !PHYSICAL_ASSET_TYPES.has(h.assetType));
  const financial = financialHoldings.length ? computeTotals(financialHoldings) : null;

  return {
    currency: 'INR',
    holdingsCount: holdings.length,
    financial,
    dayChange,
    dayChangePct: safePct(dayChange, yesterday),
    dayChangeCoverage: withDay.length,
    totalCurrentValue,
    totalInvested,
    totalProfitLoss,
    returnPct: computeReturnPct(totalProfitLoss, totalInvested),
    coverage: {
      withCurrentValue: withCurrent.length,
      withCostBasis: covered.length,
      excludedOtherCurrency: holdings.length - inr.length,
    },
    netWorth: reported.netWorth !== null ? { value: reported.netWorth, source: 'reported_by_indmoney' } : null,
    liabilities:
      reported.liabilities !== null ? { value: reported.liabilities, source: 'reported_by_indmoney' } : null,
  };
}

/** Allocation = asset-class current value ÷ total supported (INR, valued) portfolio value × 100. */
export function computeAllocation(holdings: Holding[]): AllocationSlice[] {
  const valued = holdings.filter((h) => isInr(h) && h.currentValue !== null && h.currentValue > 0);
  const total = valued.reduce((a, h) => a + h.currentValue!, 0);
  if (total <= 0) return [];

  const groups = new Map<string, { value: number; count: number }>();
  for (const h of valued) {
    const g = groups.get(h.assetType) ?? { value: 0, count: 0 };
    g.value += h.currentValue!;
    g.count += 1;
    groups.set(h.assetType, g);
  }
  return [...groups.entries()]
    .map(([assetType, g]) => ({
      assetType,
      currentValue: round(g.value, 2),
      percentage: safePct(g.value, total) ?? 0,
      holdingsCount: g.count,
    }))
    .sort((a, b) => b.currentValue - a.currentValue);
}
