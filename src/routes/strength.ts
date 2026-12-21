import { Router } from 'express';
import { monthOf } from '../domain/budget.js';
import { availableDebts, computeGoalProgress } from '../domain/goals.js';
import { parseStore } from '../domain/recurring.js';
import { strengthScore, type StrengthInputs } from '../domain/strength.js';
import type { DataSource } from '../domain/types.js';
import type { UserRepository } from '../repositories/types.js';
import { userRoute as wrap } from '../security/session.js';
import type { FxService } from '../services/fx.js';
import { paymentsFor, receiptsFor } from '../services/goalReceipts.js';
import { editedSnapshot } from '../services/loanEdits.js';
import { countedManualLiabilities } from '../services/loanStatus.js';
import { portfolioView } from '../services/portfolioView.js';
import { currentAccountBalances } from './budget.js';
import { localToday } from './goals.js';
import { RECURRING_KEY } from './recurring.js';

/** Each month's score, kept so the tile can show the change since last month. */
export const STRENGTH_HISTORY_KEY = 'strength:history';

const shift = (month: string, by: number) => {
  const [y, m] = month.split('-').map(Number);
  return monthOf(new Date(y, m - 1 + by, 1));
};
const daysBetween = (a: string, b: string) => Math.round((Date.parse(b.slice(0, 10)) - Date.parse(a.slice(0, 10))) / 86_400_000);

/** Gathers the figures the score needs, all from what PaisaTrack already holds. */
export async function strengthInputs(repo: UserRepository, dataSource: DataSource, todayIso: string, fx?: FxService): Promise<StrengthInputs> {
  const thisMonth = todayIso.slice(0, 7);
  const pastMonths = [1, 2, 3].map((n) => shift(thisMonth, -n));
  const [view, snap, manualDebts, goals, programs, plan, recurringRaw, history, rates, ...txns] = await Promise.all([
    portfolioView(repo, dataSource),
    repo.latestSnapshot(dataSource).then((s) => editedSnapshot(repo, s)),
    countedManualLiabilities(repo),
    repo.listGoals(),
    repo.listRewardPrograms(),
    repo.getBudgetPlan(),
    repo.getSetting(RECURRING_KEY),
    repo.performanceHistory(dataSource),
    fx?.inrRates().then((t) => t?.rates ?? null).catch(() => null) ?? Promise.resolve(null),
    ...pastMonths.map((m) => repo.listBudgetTransactions(m)),
  ]);

  // Budget: the last three complete months that have anything recorded.
  const kindOf = new Map(plan.categories.map((c) => [c.id, c.kind]));
  const months = txns
    .filter((t) => t.length > 0)
    .map((t) => ({
      income: t.filter((x) => kindOf.get(x.categoryId) === 'income').reduce((a, x) => a + x.amount, 0),
      expense: t.filter((x) => kindOf.get(x.categoryId) === 'expense').reduce((a, x) => a + x.amount, 0),
    }));

  // Accounts: cash and bank, and card dues, from the balances entered on the Budget page.
  const accounts = (await currentAccountBalances(repo, snap, rates)).filter((a) => a.balanceInr !== null || a.currency === 'INR');
  const inr = (a: (typeof accounts)[number]) => (a.currency === 'INR' ? a.balance : a.balanceInr);
  const withBalance = accounts.filter((a) => inr(a) !== null);
  const sum = (kinds: string[]) => withBalance.filter((a) => kinds.includes(a.kind)).reduce((t, a) => t + inr(a)!, 0);
  const hasMoney = withBalance.some((a) => a.kind === 'bank' || a.kind === 'cash');

  // Recurring: outgoing payments due over the last three months, up to today.
  const store = parseStore(recurringRaw);
  let billsDue = 0;
  let billsOnTime = 0;
  for (const item of store.items.filter((x) => x.direction === 'out')) {
    // Count only from the month it was added (or its first payment), so a new bill has no missed past.
    const from = [item.since, ...item.payments.map((p) => p.month)].filter((m): m is string => !!m).sort()[0] ?? thisMonth;
    for (const m of [thisMonth, ...pastMonths.slice(0, 2)].filter((x) => x >= from)) {
      const [y, mo] = m.split('-').map(Number);
      const last = new Date(Date.UTC(y, mo, 0)).getUTCDate();
      const due = `${m}-${String(Math.min(item.day, last)).padStart(2, '0')}`;
      if (due > todayIso) continue;
      billsDue += 1;
      const paid = item.payments.find((p) => p.month === m);
      if (paid && paid.date <= due) billsOnTime += 1;
    }
  }

  // Investments: now against the refresh closest to a year ago.
  const latest = history.at(-1);
  const yearAgo = shift(thisMonth, -12);
  const then = history.find((p) => p.capturedAt.slice(0, 7) >= yearAgo && p.totalCurrentValue !== null) ?? null;

  // Goals: active ones with a status.
  let goalsTracked = 0;
  let goalsOnTrack = 0;
  if (view.available) {
    const debts = availableDebts(snap?.liabilities?.items ?? [], manualDebts);
    const received = await Promise.all(goals.map(async (g) => (
      g.kind === 'receive' ? (await receiptsFor(repo, g, todayIso)).total : g.kind === 'payoff' ? paymentsFor(repo, g, todayIso) : null)));
    for (const [i, g] of goals.entries()) {
      const p = computeGoalProgress(g, view.holdings, todayIso, debts, received[i], programs);
      if (p.status === 'closed' || p.status === 'paused' || p.status === 'no_data') continue;
      goalsTracked += 1;
      if (p.status === 'on_track' || p.status === 'achieved') goalsOnTrack += 1;
    }
  }

  const nw = view.available ? view.summary.netWorth : null;
  return {
    months,
    cashBank: hasMoney ? sum(['bank', 'cash']) : null,
    cardDues: hasMoney ? sum(['credit_card']) : null,
    assets: nw?.assets ?? (view.available ? view.summary.totalCurrentValue : null),
    liabilities: nw?.liabilities ?? (view.available ? 0 : null),
    billsDue,
    billsOnTime,
    investmentsNow: latest?.totalCurrentValue ?? null,
    investmentsThen: then?.totalCurrentValue ?? null,
    growthDays: latest && then ? daysBetween(then.capturedAt, latest.capturedAt) : null,
    goalsTracked,
    goalsOnTrack,
  };
}

/** GET /api/strength: the score, its seven parts, and last month's score for comparison. */
export function strengthRouter({ dataSource, fx, today = localToday }: { dataSource: DataSource; fx?: FxService; today?: () => string }): Router {
  const r = Router();
  r.get('/', wrap(async (_req, res, repo) => {
    const todayIso = today();
    const month = todayIso.slice(0, 7);
    const result = strengthScore(await strengthInputs(repo, dataSource, todayIso, fx));
    let history: Record<string, number> = {};
    try {
      const v = JSON.parse((await repo.getSetting(STRENGTH_HISTORY_KEY)) ?? '{}');
      if (v && typeof v === 'object' && !Array.isArray(v)) history = v;
    } catch {
      /* start afresh */
    }
    if (result.score !== null && history[month] !== result.score) {
      history = { ...history, [month]: result.score };
      await repo.setSetting(STRENGTH_HISTORY_KEY, JSON.stringify(history));
    }
    const previousMonth = shift(month, -1);
    res.json({ ...result, month, previous: history[previousMonth] ?? null, previousMonth });
  }));
  return r;
}
