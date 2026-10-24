import { round, safePct } from './numbers.js';
import type { Holding } from './types.js';

/** A specific holding tagged to a goal. The name is kept so it still reads well if the holding is sold. */
export interface GoalHolding {
  /** Holding id from normalisation (stable across syncs for the same instrument, broker and currency). */
  key: string;
  name: string;
  assetType: string;
}

export interface GoalInput {
  name: string;
  targetAmount: number;
  /** YYYY-MM-DD */
  targetDate: string;
  /** Whole asset types that count. */
  assetTypes: string[];
  /** Individual holdings that count, in addition to the asset types. */
  holdings: GoalHolding[];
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
  /** Current value of INR holdings in the goal's asset types; null when nothing is synced. */
  currentAmount: number | null;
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

export function computeGoalProgress(goal: Goal, holdings: Holding[] | null, todayIso: string): GoalProgress {
  const base = { ...goal, missingAssetTypes: [] as string[], missingHoldings: [] as string[] };
  if (goal.closedAt) {
    const final = goal.closedAmount ?? 0;
    return {
      ...base, currentAmount: final, progressPct: safePct(final, goal.targetAmount), remainingAmount: 0, monthsLeft: null,
      monthlyNeeded: null, status: 'closed', expectedAmount: null, expectedPct: null, shortfall: null,
    };
  }
  if (!goal.enabled) {
    // Paused goals still show how much counts, but no pace, status or monthly target.
    const current = amountCounting(goal, holdings);
    return {
      ...base, currentAmount: current, progressPct: current === null ? null : safePct(current, goal.targetAmount),
      remainingAmount: current === null ? null : round(Math.max(goal.targetAmount - current, 0), 2), monthsLeft: null,
      monthlyNeeded: null, status: 'paused', expectedAmount: null, expectedPct: null, shortfall: null,
    };
  }
  if (!holdings) {
    return {
      ...base, currentAmount: null, progressPct: null, remainingAmount: null, monthsLeft: null, monthlyNeeded: null,
      status: 'no_data', expectedAmount: null, expectedPct: null, shortfall: null,
    };
  }
  const present = new Set(holdings.map((h) => h.assetType));
  const presentKeys = new Set(holdings.map((h) => h.id));
  const current = amountCounting(goal, holdings)!;
  const remaining = round(Math.max(goal.targetAmount - current, 0), 2);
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
  if (current >= goal.targetAmount) status = 'achieved';
  else if (days <= 0) status = 'past_target_date';
  else status = current + tolerance >= expected ? 'on_track' : 'behind';

  return {
    expectedAmount: expected,
    expectedPct: safePct(expected, goal.targetAmount),
    shortfall: status === 'behind' || status === 'past_target_date' ? round(Math.max(expected - current, 0), 2) : 0,
    ...base,
    missingAssetTypes: goal.assetTypes.filter((t) => !present.has(t)),
    missingHoldings: goal.holdings.filter((h) => !presentKeys.has(h.key)).map((h) => h.name),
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
export function overlaps(goals: Goal[], holdings: Holding[] | null): string[] {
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
export function amountCounting(goal: Pick<GoalInput, 'assetTypes' | 'holdings'>, holdings: Holding[] | null): number | null {
  if (!holdings) return null;
  return round(
    holdings.filter((h) => counts(goal, h) && h.currency === 'INR' && h.currentValue !== null).reduce((a, h) => a + h.currentValue!, 0),
    2,
  );
}
