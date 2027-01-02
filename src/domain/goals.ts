import { round, safePct } from './numbers.js';
import type { RewardProgram } from './rewards.js';
import type { Holding } from './types.js';

/** A specific holding tagged to a goal. The name is kept so it still reads well if the holding is sold. */
export interface GoalHolding {
  /** Holding id from normalisation (stable across syncs for the same instrument, broker and currency). */
  key: string;
  name: string;
  assetType: string;
}

/** A loan or card linked to a pay-off goal. The name is kept so it still reads well once the debt is gone. */
export interface GoalLiability {
  /** `indmoney:<kind>:<name>` for INDmoney loans and cards, `manual:<id>` for debts added in this app. */
  key: string;
  name: string;
  kind: 'loan' | 'credit_card' | 'other';
}

/** A debt as it stands now, from the latest INDmoney sync or the manual liabilities. */
export interface Debt extends GoalLiability {
  source: 'indmoney' | 'manual';
  /** Outstanding amount; null when INDmoney did not report it. */
  amount: number | null;
}

/** The Budget lines a pay-off goal is linked to, and how they compare with what the goal needs. */
export interface GoalBudgetLink {
  lines: { id: number; name: string; planned: number; paidThisMonth: number }[];
  /** Planned per month across the linked lines. */
  planned: number;
  /** Recorded this month on the linked lines (Budget transactions). */
  paidThisMonth: number;
}

/**
 * 'save' builds up assets to a target; 'payoff' clears linked debts; 'receive' collects money owed to you
 * (e.g. someone repaying you), counted from the Budget income lines it is linked to.
 */
export type GoalKind = 'save' | 'payoff' | 'receive';

/** One month of a 'receive' goal: what was due, and what came in (null for months that haven't come yet). */
export interface GoalScheduleMonth {
  /** YYYY-MM */
  month: string;
  planned: number;
  received: number | null;
}

export interface GoalInput {
  name: string;
  kind: GoalKind;
  /** For a pay-off goal, the outstanding when the goal started (set by the server). */
  targetAmount: number;
  /** YYYY-MM-DD */
  targetDate: string;
  /** Whole asset types that count. */
  assetTypes: string[];
  /** Individual holdings that count, in addition to the asset types. */
  holdings: GoalHolding[];
  /** Pay-off goals: the debts to clear. */
  liabilities: GoalLiability[];
  /** Pay-off goals: Budget lines (usually under Debt Repayment) that pay these debts each month. Receive goals: the income lines the money arrives on. */
  budgetItemIds: number[];
  /** Saving goals: reward programs (miles, hotel points) whose ₹ estimate counts toward the goal. */
  rewardIds: number[];
}

/** A reward program tagged to a goal, as it stands now. */
export interface GoalReward {
  id: number;
  name: string;
  points: number;
  /** Your ₹ estimate of the points; null counts as ₹0. */
  value: number | null;
}

/** Where the goal started: the amount that already counted, and when. Drives "on track". */
export interface GoalBaseline {
  startAmount: number | null;
  /** YYYY-MM-DD */
  startDate: string;
}

export interface Goal extends GoalInput, GoalBaseline {
  id: number;
  /** Set when an achieved goal is closed; the amount is frozen at that moment. */
  closedAt: string | null;
  closedAmount: number | null;
  /** false = paused: kept, but not tracked on the dashboard. */
  enabled: boolean;
  createdAt: string;
  updatedAt: string;
}

export type GoalStatus = 'achieved' | 'on_track' | 'behind' | 'past_target_date' | 'no_data' | 'closed' | 'paused';

export interface GoalProgress extends Goal {
  /**
   * Saving goals: current value of what the goal counts. Pay-off goals: how much has been paid off
   * since the goal started. null when nothing is synced.
   */
  currentAmount: number | null;
  /** Pay-off goals: what is still owed on the linked debts (can exceed the target if more was borrowed). */
  outstandingAmount: number | null;
  /** Linked debts that no longer appear (deleted, or dropped by INDmoney); counted as cleared. */
  missingLiabilities: string[];
  /** Pay-off goals linked to Budget lines: what the budget plans each month, and what was recorded this month. */
  budget: GoalBudgetLink | null;
  /** Saving goals: the tagged reward programs, and how much of `currentAmount` they make up. */
  rewards: GoalReward[];
  rewardsAmount: number;
  progressPct: number | null;
  remainingAmount: number | null;
  monthsLeft: number | null;
  /** Remaining ÷ months left, assuming no investment returns. */
  monthlyNeeded: number | null;
  status: GoalStatus;
  /** Asset types picked for the goal that the latest sync does not contain. */
  missingAssetTypes: string[];
  /** Tagged holdings the latest sync no longer contains (counted as ₹0). */
  missingHoldings: string[];
  /** Receive goals: every month from the start to the target date. */
  schedule?: GoalScheduleMonth[];
  /** Pay-off goals with Budget lines: what was paid on them each month, from the start month to this one. */
  payments?: { month: string; paid: number }[];
  /** Where a straight-line path from the start amount to the target says you should be today. */
  expectedAmount: number | null;
  expectedPct: number | null;
  /** How far below the expected amount you are (0 when on track). */
  shortfall: number | null;
}

/** Whole calendar months from one date to another (24 Oct → 24 Jan = 3), rounded down. */
function wholeMonthsBetween(fromIso: string, toIso: string): number {
  const [y1, m1, d1] = fromIso.split('-').map(Number);
  const [y2, m2, d2] = toIso.split('-').map(Number);
  return (y2 - y1) * 12 + (m2 - m1) - (d2 < d1 ? 1 : 0);
}

function daysBetween(fromIso: string, toIso: string): number {
  return Math.round((Date.parse(`${toIso}T00:00:00Z`) - Date.parse(`${fromIso}T00:00:00Z`)) / 86_400_000);
}

/**
 * Pay-off goals: what is still owed on the linked debts, and which of them have disappeared.
 * A debt that is gone counts as cleared; null when none of the linked debts can be found.
 */
export function outstandingOn(goal: Pick<GoalInput, 'liabilities'>, debts: Debt[]) {
  const linked = goal.liabilities.map((l) => ({ l, found: debts.filter((d) => d.key === l.key) }));
  const missing = linked.filter((x) => x.found.length === 0).map((x) => x.l.name);
  if (linked.length && missing.length === linked.length) return { outstanding: null, missing };
  const outstanding = linked.flatMap((x) => x.found).reduce((a, d) => a + (d.amount ?? 0), 0);
  return { outstanding: round(outstanding, 2), missing };
}

/**
 * How far a goal has got. Saving goals count the current value of their assets; pay-off goals count
 * how much of the starting debt has been paid off. Both then use the same pace: a straight line from
 * where the goal started to the target on the target date.
 *
 * `fromBudget` is what was recorded on the goal's linked Budget lines since it started: money received for a
 * 'receive' goal, payments made for a 'payoff' goal (null when it has no linked lines).
 */
export function computeGoalProgress(
  goal: Goal, holdings: Holding[] | null, todayIso: string, debts: Debt[] = [], fromBudget: number | null = null, programs: RewardProgram[] = [],
): GoalProgress {
  const payoff = goal.kind === 'payoff';
  const owed = payoff ? outstandingOn(goal, debts) : null;
  // Pay-off: paid so far is the larger of how far the debts have come down (starting debt − what they still say
  // is owed, never below 0 if more was borrowed) and the payments recorded on the linked Budget lines. Taking the
  // larger means a payment counts once, whether or not the debt was also edited after it.
  const byDebt = owed?.outstanding == null ? null : round(Math.max(goal.targetAmount - owed.outstanding, 0), 2);
  const paid = payoff && fromBudget !== null && fromBudget > 0 ? round(fromBudget, 2) : null;
  const paymentsLead = paid !== null && (byDebt === null || paid > byDebt);
  const reached = payoff
    ? paymentsLead ? paid : byDebt
    : goal.kind === 'receive' ? fromBudget : amountCounting(goal, holdings, programs);
  const remainingOf = (current: number) =>
    payoff && !paymentsLead ? owed!.outstanding! : round(Math.max(goal.targetAmount - current, 0), 2);
  const base = {
    ...goal,
    missingAssetTypes: [] as string[],
    missingHoldings: [] as string[],
    missingLiabilities: owed?.missing ?? [],
    outstandingAmount: owed?.outstanding ?? null,
    budget: null,
    rewards: goal.kind === 'save' ? linkedRewards(goal, programs) : [],
    rewardsAmount: goal.kind === 'save' ? rewardsWorth(goal, programs) : 0,
  };

  if (goal.closedAt) {
    const final = goal.closedAmount ?? 0;
    return {
      ...base, currentAmount: final, progressPct: safePct(final, goal.targetAmount), remainingAmount: 0, monthsLeft: null,
      monthlyNeeded: null, status: 'closed', expectedAmount: null, expectedPct: null, shortfall: null,
      outstandingAmount: payoff ? 0 : null,
    };
  }
  if (!goal.enabled) {
    // Paused goals still show how much counts, but no pace, status or monthly target.
    return {
      ...base, currentAmount: reached, progressPct: reached === null ? null : safePct(reached, goal.targetAmount),
      remainingAmount: reached === null ? null : remainingOf(reached), monthsLeft: null,
      monthlyNeeded: null, status: 'paused', expectedAmount: null, expectedPct: null, shortfall: null,
    };
  }
  if (reached === null) {
    return {
      ...base, currentAmount: null, progressPct: null, remainingAmount: null, monthsLeft: null, monthlyNeeded: null,
      status: 'no_data', expectedAmount: null, expectedPct: null, shortfall: null,
    };
  }
  const current = reached;
  const remaining = remainingOf(current);
  const days = daysBetween(todayIso, goal.targetDate);
  // Rounded down (minimum 1) so the monthly amount is never understated.
  const monthsLeft = days > 0 ? Math.max(1, wholeMonthsBetween(todayIso, goal.targetDate)) : 0;

  // Straight line from (startDate, startAmount) to (targetDate, targetAmount).
  const start = Math.min(goal.startAmount ?? current, goal.targetAmount);
  const totalDays = daysBetween(goal.startDate, goal.targetDate);
  const elapsed = Math.min(Math.max(daysBetween(goal.startDate, todayIso) / Math.max(totalDays, 1), 0), 1);
  const expected = round(start + (goal.targetAmount - start) * elapsed, 2);
  // A small tolerance (0.5% of target) so rounding noise never flips a goal to "behind".
  const tolerance = goal.targetAmount * 0.005;

  let status: GoalStatus;
  if (payoff ? remaining <= 0 : current >= goal.targetAmount) status = 'achieved';
  else if (days <= 0) status = 'past_target_date';
  else status = current + tolerance >= expected ? 'on_track' : 'behind';

  const present = new Set((holdings ?? []).map((h) => h.assetType));
  const presentKeys = new Set((holdings ?? []).map((h) => h.id));
  return {
    expectedAmount: expected,
    expectedPct: safePct(expected, goal.targetAmount),
    shortfall: status === 'behind' || status === 'past_target_date' ? round(Math.max(expected - current, 0), 2) : 0,
    ...base,
    missingAssetTypes: goal.kind !== 'save' || !holdings ? [] : goal.assetTypes.filter((t) => !present.has(t)),
    missingHoldings: goal.kind !== 'save' || !holdings ? [] : goal.holdings.filter((h) => !presentKeys.has(h.key)).map((h) => h.name),
    currentAmount: current,
    progressPct: safePct(current, goal.targetAmount),
    remainingAmount: remaining,
    monthsLeft,
    monthlyNeeded: status === 'on_track' || status === 'behind' ? round(remaining / monthsLeft, 2) : null,
    status,
  };
}

/** Does this goal count this holding (by asset type or by tag)? */
export function counts(goal: Pick<GoalInput, 'assetTypes' | 'holdings'>, h: Holding): boolean {
  return goal.assetTypes.includes(h.assetType) || goal.holdings.some((t) => t.key === h.id);
}

/**
 * What more than one goal counts (its full value counts toward each): shared asset types by name,
 * plus individually tagged holdings that another goal also counts.
 */
export function overlaps(allGoals: Goal[], holdings: Holding[] | null): string[] {
  const goals = allGoals.filter((g) => g.kind !== 'payoff');
  const out = new Set<string>();
  const typeCount = new Map<string, number>();
  for (const g of goals) for (const t of new Set(g.assetTypes)) typeCount.set(t, (typeCount.get(t) ?? 0) + 1);
  for (const [t, n] of typeCount) if (n > 1) out.add(t);
  for (const h of holdings ?? []) {
    if (typeCount.get(h.assetType)! > 1) continue; // already reported via its asset type
    const n = goals.filter((g) => counts(g, h)).length;
    if (n > 1) out.add(h.assetName);
  }
  return [...out].sort();
}

/**
 * Current value of everything the goal counts: whole asset types plus tagged holdings, each holding
 * counted once even if it matches both. Also the baseline recorded when a goal is created.
 */
export function amountCounting(
  goal: Pick<GoalInput, 'assetTypes' | 'holdings'> & { rewardIds?: number[] }, holdings: Holding[] | null, programs: RewardProgram[] = [],
): number | null {
  const fromRewards = rewardsWorth(goal, programs);
  if (!holdings) return fromRewards > 0 ? fromRewards : null;
  return round(
    holdings.filter((h) => counts(goal, h) && h.currency === 'INR' && h.currentValue !== null).reduce((a, h) => a + h.currentValue!, 0) + fromRewards,
    2,
  );
}

/** The goal's tagged reward programs that still exist. */
export function linkedRewards(goal: { rewardIds?: number[] }, programs: RewardProgram[]): GoalReward[] {
  const ids = goal.rewardIds ?? [];
  return programs.filter((p) => ids.includes(p.id)).map((p) => ({ id: p.id, name: p.name, points: p.points, value: p.value }));
}

/** What the goal's tagged reward programs are worth, at your own ₹ estimate (a program without one counts ₹0). */
export function rewardsWorth(goal: { rewardIds?: number[] }, programs: RewardProgram[]): number {
  return round(linkedRewards(goal, programs).reduce((a, p) => a + (p.value ?? 0), 0), 2);
}

/** Every debt a pay-off goal can link: INDmoney loans from the latest sync (its cards are left out), and manual ones. */
export function availableDebts(
  indmoney: { kind: Debt['kind']; name: string; amount: number | null; source?: string }[],
  manual: { id: number; name: string; kind: Debt['kind']; amount: number }[],
): Debt[] {
  return [
    ...indmoney
      .filter((l) => !l.source && l.kind !== 'credit_card')
      .map((l) => ({ key: `indmoney:${l.kind}:${l.name}`, name: l.name, kind: l.kind, source: 'indmoney' as const, amount: l.amount })),
    ...manual.map((d) => ({ key: `manual:${d.id}`, name: d.name, kind: d.kind, source: 'manual' as const, amount: d.amount })),
  ];
}
