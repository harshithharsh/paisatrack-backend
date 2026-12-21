import { editedSnapshot } from './loanEdits.js';
import { countedManualLiabilities } from './loanStatus.js';
import { computeAllocation, computeSummary } from '../domain/calculations.js';
import { manualToHolding } from '../domain/manual.js';
import type { AllocationSlice, DataSource, Holding, PortfolioSummary } from '../domain/types.js';
import type { Snapshot, UserRepository } from '../repositories/types.js';
import { currentAccountBalances, SAVINGS_ASSET_TYPE } from '../routes/budget.js';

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
 * Totals and allocation are recomputed so both sources are treated identically. Net worth is PaisaTrack's own:
 * all holdings' value minus all liabilities (INDmoney's reported total plus debts you added).
 * Liabilities stay exactly as INDmoney reported them.
 */
/** Synced holdings you chose not to see (e.g. one you track by hand instead), matched on name and account. */
export interface HiddenHolding { name: string; broker: string | null }
const HIDDEN_KEY = 'holdings:hidden';
const sameHolding = (h: { assetName: string; broker: string | null }, x: HiddenHolding) =>
  h.assetName.trim().toLowerCase() === x.name.trim().toLowerCase() && (h.broker ?? '').toLowerCase() === (x.broker ?? '').toLowerCase();

export async function hiddenHoldings(repo: UserRepository): Promise<HiddenHolding[]> {
  try {
    const v = JSON.parse((await repo.getSetting(HIDDEN_KEY)) ?? '[]');
    return Array.isArray(v) ? v : [];
  } catch {
    return [];
  }
}
export async function setHiddenHoldings(repo: UserRepository, list: HiddenHolding[]) {
  await repo.setSetting(HIDDEN_KEY, JSON.stringify(list));
}

/** Your names for synced asset classes: INDmoney's / Upstox's name → yours (e.g. "Others" → "Watches"). */
const CLASS_NAMES_KEY = 'holdings:assetTypeNames';
export async function assetTypeNames(repo: UserRepository): Promise<Record<string, string>> {
  try {
    const v = JSON.parse((await repo.getSetting(CLASS_NAMES_KEY)) ?? '{}');
    return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
  } catch {
    return {};
  }
}

/**
 * Renames an asset class (or merges it into another): your own entries in it change type, and synced holdings
 * that show under it are remembered by their original class name, so they keep syncing under the new name.
 */
export async function renameAssetType(repo: UserRepository, from: string, to: string): Promise<{ manual: number }> {
  const names = await assetTypeNames(repo);
  // Original names that currently show as `from` (renamed earlier, or never renamed) now show as `to`.
  for (const [original, shown] of Object.entries(names)) if (shown === from) names[original] = to;
  // And a synced class still called `from` (never renamed) shows as `to` too.
  names[from] = to;
  for (const [original, shown] of Object.entries(names)) if (original === shown) delete names[original];
  await repo.setSetting(CLASS_NAMES_KEY, JSON.stringify(names));
  let manual = 0;
  for (const m of await repo.listManualInvestments()) {
    if (m.assetType !== from) continue;
    await repo.updateManualInvestment(m.id, { name: m.name, assetType: to, quantity: m.quantity, investedAmount: m.investedAmount, currentValue: m.currentValue });
    manual++;
  }
  return { manual };
}

export async function portfolioView(repo: UserRepository, dataSource: DataSource): Promise<PortfolioView> {
  const [snapshot, manual, manualDebts, hidden, names] = await Promise.all([
    repo.latestSnapshot(dataSource).then((s) => editedSnapshot(repo, s)),
    repo.listManualInvestments(),
    countedManualLiabilities(repo),
    hiddenHoldings(repo),
    assetTypeNames(repo),
  ]);
  const manualHoldings = manual.map(manualToHolding);
  // Hidden synced holdings are left out everywhere: lists, totals, allocation, net worth and goals.
  const synced = (snapshot?.holdings ?? [])
    .filter((h) => !hidden.some((x) => sameHolding(h, x)))
    .map((h) => (names[h.assetType] ? { ...h, assetType: names[h.assetType] } : h));
  const holdings = [...synced, ...manualHoldings];
  const summary = computeSummary(holdings, {
    netWorth: snapshot?.summary.netWorth?.value ?? null,
    liabilities: snapshot?.summary.liabilities?.value ?? null,
  });
  if (manualDebts.length) {
    const total = Math.round(manualDebts.reduce((a, d) => a + d.amount, 0) * 100) / 100;
    summary.manualLiabilities = { count: manualDebts.length, total };
  }
  // Money in bank, cash and wallets (Budget page balances). Skip a bank whose INDmoney savings account is already a holding.
  const inIndmoney = new Set(synced.filter((h) => h.assetType === SAVINGS_ASSET_TYPE || h.assetType === names[SAVINGS_ASSET_TYPE]).map((h) => `indmoney:bank:${h.assetName}`));
  const counted = (await currentAccountBalances(repo, snapshot))
    .filter((a) => a.kind !== 'credit_card' && a.balanceInr !== null)
    .filter((a) => !(a.referenceKey && inIndmoney.has(a.referenceKey)));
  if (counted.length) {
    summary.accounts = { count: counted.length, total: Math.round(counted.reduce((t, a) => t + (a.balanceInr ?? 0), 0) * 100) / 100 };
  }
  if (summary.totalCurrentValue !== null || summary.accounts) {
    const owed = Math.round(((summary.liabilities?.value ?? 0) + (summary.manualLiabilities?.total ?? 0)) * 100) / 100;
    const assets = Math.round(((summary.totalCurrentValue ?? 0) + (summary.accounts?.total ?? 0)) * 100) / 100;
    summary.netWorth = {
      value: Math.round((assets - owed) * 100) / 100,
      source: 'paisatrack',
      assets,
      liabilities: owed,
    };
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
