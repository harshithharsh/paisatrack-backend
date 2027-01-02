import { editedSnapshot } from './loanEdits.js';
import { countedManualLiabilities } from './loanStatus.js';
import { computeAllocation, computeSummary } from '../domain/calculations.js';
import { manualToHolding } from '../domain/manual.js';
import type { AllocationSlice, DataSource, Holding, Liability, PortfolioSummary } from '../domain/types.js';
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
  const money = await budgetMoney(repo, snapshot, names[SAVINGS_ASSET_TYPE] ?? SAVINGS_ASSET_TYPE);
  // Hidden synced holdings are left out everywhere: lists, totals, allocation, net worth and goals. INDmoney's savings
  // accounts are left out too: bank balances are the Budget page's, shown here as Savings Accounts.
  const synced = (snapshot?.holdings ?? [])
    .filter((h) => h.assetType !== SAVINGS_ASSET_TYPE && !hidden.some((x) => sameHolding(h, x)))
    .map((h) => (names[h.assetType] ? { ...h, assetType: names[h.assetType] } : h));
  const holdings = [...synced, ...manualHoldings, ...money.banks];
  // INDmoney's loans only: credit cards are the Budget page's (summary.budgetCards).
  const report = snapshot?.liabilities;
  const indmoneyLoans = report ? report.loansTotal ?? sumAmounts(report.items.filter((l) => l.kind !== 'credit_card')) : null;
  const summary = computeSummary(holdings, {
    netWorth: snapshot?.summary.netWorth?.value ?? null,
    liabilities: report ? indmoneyLoans : snapshot?.summary.liabilities?.value ?? null,
  });
  if (manualDebts.length) {
    const total = Math.round(manualDebts.reduce((a, d) => a + d.amount, 0) * 100) / 100;
    summary.manualLiabilities = { count: manualDebts.length, total };
  }
  // Cash and wallets from the Budget page (its bank accounts are already holdings above).
  if (money.other.length) summary.accounts = { count: money.other.length, total: sumAmounts(money.other.map((a) => ({ amount: a.balanceInr }))) };
  if (money.cards.length) summary.budgetCards = { count: money.cards.length, total: sumAmounts(money.cards) };
  if (summary.totalCurrentValue !== null || summary.accounts) {
    const owed = Math.round(((summary.liabilities?.value ?? 0) + (summary.manualLiabilities?.total ?? 0) + (summary.budgetCards?.total ?? 0)) * 100) / 100;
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
    available: snapshot !== null || manualHoldings.length > 0 || money.banks.length > 0,
  };
}

const sumAmounts = (xs: { amount: number | null }[]) => Math.round(xs.reduce((t, x) => t + (x.amount ?? 0), 0) * 100) / 100;

/**
 * The Budget page's accounts as PaisaTrack counts them: bank accounts as Savings Accounts holdings, credit cards as
 * debts (what they owe), and cash and wallets as money on hand. A card linked to a debt you added by hand is that
 * debt already, so it isn't counted again.
 */
export async function budgetMoney(repo: UserRepository, snapshot: Snapshot | null, savingsType = SAVINGS_ASSET_TYPE) {
  const accounts = await currentAccountBalances(repo, snapshot);
  const banks: Holding[] = accounts
    .filter((a) => a.kind === 'bank' && a.balanceInr !== null)
    .map((a) => ({
      id: `budget-${a.id}`, assetName: a.name, assetType: savingsType, symbol: null, broker: 'Budget', currency: 'INR', currencyAssumed: false,
      quantity: null, investedAmount: null, currentValue: a.balanceInr, profitLoss: null, returnPct: null, dayChange: null,
      source: 'budget', budgetAccountId: a.id ?? undefined,
    }));
  const cards: Liability[] = accounts
    .filter((a) => a.kind === 'credit_card' && !a.referenceKey?.startsWith('manual:') && (a.balanceInr ?? 0) > 0)
    .map((a) => ({ id: `budget-${a.id}`, kind: 'credit_card', name: a.name, detail: null, amount: a.balanceInr, dueDate: null, source: 'budget', budgetAccountId: a.id ?? undefined }));
  const other = accounts.filter((a) => a.kind !== 'bank' && a.kind !== 'credit_card' && a.balanceInr !== null);
  return { banks, cards, other };
}
