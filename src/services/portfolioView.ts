import { computeAllocation, computeSummary } from '../domain/calculations.js';
import { manualToHolding } from '../domain/manual.js';
import type { AllocationSlice, DataSource, Holding, PortfolioSummary } from '../domain/types.js';
import type { Repository, Snapshot } from '../repositories/types.js';

export interface PortfolioView {
  snapshot: Snapshot | null;
  /** INDmoney holdings from the latest sync plus hand-entered investments. */
  holdings: Holding[];
  summary: PortfolioSummary;
  allocation: AllocationSlice[];
  /** true when there is anything to show (a sync or at least one manual investment). */
  available: boolean;
}

/**
 * The portfolio as the app shows it: the latest INDmoney snapshot with manual investments merged in.
 * Totals and allocation are recomputed so both sources are treated identically; net worth and
 * liabilities stay exactly as INDmoney reported them.
 */
export async function portfolioView(repo: Repository, dataSource: DataSource): Promise<PortfolioView> {
  const [snapshot, manual, manualDebts] = await Promise.all([
    repo.latestSnapshot(dataSource),
    repo.listManualInvestments(),
    repo.listManualLiabilities(),
  ]);
  const manualHoldings = manual.map(manualToHolding);
  const holdings = [...(snapshot?.holdings ?? []), ...manualHoldings];
  const summary = computeSummary(holdings, {
    netWorth: snapshot?.summary.netWorth?.value ?? null,
    liabilities: snapshot?.summary.liabilities?.value ?? null,
  });
  if (manualDebts.length) {
    const total = Math.round(manualDebts.reduce((a, d) => a + d.amount, 0) * 100) / 100;
    summary.manualLiabilities = { count: manualDebts.length, total };
  }
  if (manualHoldings.length) {
    summary.manual = {
      count: manualHoldings.length,
      currentValue: Math.round(manualHoldings.reduce((a, h) => a + (h.currentValue ?? 0), 0) * 100) / 100,
    };
  }
  return {
    snapshot,
    holdings: holdings.sort((a, b) => (b.currentValue ?? -1) - (a.currentValue ?? -1)),
    summary,
    allocation: computeAllocation(holdings),
    available: snapshot !== null || manualHoldings.length > 0,
  };
}
