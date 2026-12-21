import { editedSnapshot } from './loanEdits.js';
import { countedManualLiabilities } from './loanStatus.js';
import { monthOf } from '../domain/budget.js';
import { availableDebts, computeGoalProgress } from '../domain/goals.js';
import type { DataSource } from '../domain/types.js';
import type { UserRepository } from '../repositories/types.js';
import type { BudgetRouter } from '../routes/budget.js';
import { paymentsFor, receiptsFor } from './goalReceipts.js';
import { portfolioView, type PortfolioView } from './portfolioView.js';
import { strengthScore } from '../domain/strength.js';
import { strengthInputs } from '../routes/strength.js';

/** The parts of the Budget month view the brief reads. */
interface MonthView {
  month: string;
  hasPlan: boolean;
  totals: { plannedIncome: number; plannedExpense: number; actualIncome: number; actualExpense: number };
  categories: { name: string; kind: 'income' | 'expense'; planned: number; actual: number }[];
}

const r0 = (n: number | null | undefined) => (n == null ? null : Math.round(n));
const r1 = (n: number | null | undefined) => (n == null ? null : Math.round(n * 10) / 10);

/** The whole picture in one compact object, for the dashboard brief and for Rupa's get_overview tool: totals, allocation, biggest movers, debts, goals and this month's budget. */
export async function briefFacts(repo: UserRepository, dataSource: DataSource, budget: BudgetRouter, today: Date, shared?: PortfolioView) {
  const view = shared ?? (await portfolioView(repo, dataSource));
  if (!view.available) return null;
  const s = view.summary;
  const iso = `${today.getFullYear()}-${String(today.getMonth() + 1).padStart(2, '0')}-${String(today.getDate()).padStart(2, '0')}`;
  const [snap, manualDebts, goals, month, programs, strength] = await Promise.all([
    repo.latestSnapshot(dataSource).then((s) => editedSnapshot(repo, s)), countedManualLiabilities(repo), repo.listGoals(),
    budget.view(repo, monthOf(today)) as Promise<unknown> as Promise<MonthView>,
    repo.listRewardPrograms(),
    strengthInputs(repo, dataSource, iso).then(strengthScore).catch(() => null),
  ]);
  const received = await Promise.all(goals.map(async (g) => (
    g.kind === 'receive' ? (await receiptsFor(repo, g, iso)).total : g.kind === 'payoff' ? paymentsFor(repo, g, iso) : null)));
  const debts = availableDebts(snap?.liabilities?.items ?? [], manualDebts);
  const financial = (h: { assetType: string }) => !/real estate|vehicle/i.test(h.assetType);
  const movers = view.holdings
    .filter((h) => financial(h) && h.returnPct != null && h.currentValue != null && h.investedAmount != null && h.investedAmount >= 1000)
    .sort((a, b) => b.returnPct! - a.returnPct!);
  const row = (h: (typeof movers)[number]) => ({ name: h.assetName, type: h.assetType, value: r0(h.currentValue), gain: r0(h.profitLoss), returnPct: r1(h.returnPct) });

  return {
    today: iso,
    figuresAsOf: snap?.capturedAt ?? null,
    netWorth: s.netWorth ? { value: r0(s.netWorth.value), assets: r0(s.netWorth.assets), liabilities: r0(s.netWorth.liabilities) } : null,
    allAssets: { value: r0(s.totalCurrentValue), invested: r0(s.totalInvested), gain: r0(s.totalProfitLoss), returnPct: r1(s.returnPct), holdings: s.holdingsCount },
    financialAssets: s.financial
      ? { value: r0(s.financial.totalCurrentValue), invested: r0(s.financial.totalInvested), gain: r0(s.financial.totalProfitLoss), returnPct: r1(s.financial.returnPct) }
      : null,
    today_change: s.dayChange == null ? null : { amount: r0(s.dayChange), holdingsReporting: s.dayChangeCoverage ?? 0 },
    allocation: view.allocation.slice(0, 8).map((a) => ({ type: a.assetType, value: r0(a.currentValue), sharePct: r1(a.percentage) })),
    bestHoldings: movers.slice(0, 4).map(row),
    worstHoldings: movers.slice(-4).reverse().filter((h) => h.returnPct! < 0).map(row),
    holdingsWithoutCost: s.coverage.withCurrentValue - s.coverage.withCostBasis,
    debts: debts.filter((d) => (d.amount ?? 0) > 0).map((d) => ({ name: d.name, kind: d.kind, owed: r0(d.amount) })),
    goals: goals
      .map((g, i) => computeGoalProgress(g, view.holdings, iso, debts, received[i], programs))
      .filter((g) => g.status !== 'closed' && g.status !== 'paused')
      .map((g) => ({
        name: g.name, kind: g.kind, target: r0(g.targetAmount), targetDate: g.targetDate, status: g.status,
        progressPct: r1(g.progressPct), expectedPctByNow: r1(g.expectedPct), neededPerMonth: r0(g.monthlyNeeded),
      })),
    // PaisaTrack's 0–100 Strength Score and its seven parts (shown beside the brief on the dashboard).
    strengthScore: strength?.score == null ? null : {
      score: strength.score, band: strength.band,
      parts: strength.parts.filter((p) => p.points !== null).map((p) => ({ part: p.label, points: p.points, outOf: p.weight, measured: p.value })),
    },
    budgetThisMonth: month.hasPlan
      ? {
          month: month.month,
          income: { planned: r0(month.totals.plannedIncome), received: r0(month.totals.actualIncome) },
          expenses: { planned: r0(month.totals.plannedExpense), spent: r0(month.totals.actualExpense) },
          overBudget: month.categories
            .filter((c) => c.kind === 'expense' && c.planned > 0 && c.actual > c.planned)
            .map((c) => ({ category: c.name, planned: r0(c.planned), spent: r0(c.actual) })),
        }
      : null,
  };
}

