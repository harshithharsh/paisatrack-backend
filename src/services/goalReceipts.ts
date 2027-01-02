import { monthOf } from '../domain/budget.js';
import type { Goal, GoalScheduleMonth } from '../domain/goals.js';
import type { UserRepository } from '../repositories/types.js';

const nextMonth = (m: string) => {
  const [y, mo] = m.split('-').map(Number);
  return mo === 12 ? `${y + 1}-01` : `${y}-${String(mo + 1).padStart(2, '0')}`;
};

/**
 * For a 'payoff' goal: the payments recorded on its linked Budget lines from the day it started up to today.
 * null when the goal has no linked lines.
 */
export async function paymentsFor(repo: UserRepository, goal: Goal, todayIso: string): Promise<number | null> {
  return (await paymentHistory(repo, goal, todayIso))?.total ?? null;
}

/**
 * The same payments month by month, from the goal's start month to this month (months with none are ₹0).
 * null when the goal has no linked lines.
 */
export async function paymentHistory(repo: UserRepository, goal: Goal, todayIso: string): Promise<{ total: number; months: { month: string; paid: number }[] } | null> {
  if (!goal.budgetItemIds.length) return null;
  const now = monthOf(new Date(`${todayIso}T12:00:00`));
  const months: { month: string; paid: number }[] = [];
  for (let m = goal.startDate.slice(0, 7), n = 0; m <= now && n < 600; m = nextMonth(m), n++) {
    let paid = 0;
    for (const t of await repo.listBudgetTransactions(m)) {
      if (t.itemId !== null && goal.budgetItemIds.includes(t.itemId) && t.date >= goal.startDate && t.date <= todayIso) paid += t.amount;
    }
    months.push({ month: m, paid: Math.round(paid * 100) / 100 });
  }
  return { total: Math.round(months.reduce((a, x) => a + x.paid, 0) * 100) / 100, months };
}

/**
 * For a 'receive' goal: what has come in on its Budget income lines since it started, month by month.
 * Every month from the start to the target date is listed; months that haven't come yet have no amount.
 * The amount due each month is the target spread evenly over those months.
 */
export async function receiptsFor(repo: UserRepository, goal: Goal, todayIso: string): Promise<{ total: number; schedule: GoalScheduleMonth[] }> {
  const first = goal.startDate.slice(0, 7);
  const last = goal.targetDate.slice(0, 7);
  const now = monthOf(new Date(`${todayIso}T12:00:00`));
  const months: string[] = [];
  for (let m = first; m <= last && months.length < 600; m = nextMonth(m)) months.push(m);
  const planned = months.length ? Math.round((goal.targetAmount / months.length) * 100) / 100 : goal.targetAmount;
  const schedule: GoalScheduleMonth[] = [];
  let total = 0;
  for (const month of months) {
    if (month > now) {
      schedule.push({ month, planned, received: null });
      continue;
    }
    const txns = await repo.listBudgetTransactions(month);
    const got = Math.round(txns.filter((t) => t.itemId !== null && goal.budgetItemIds.includes(t.itemId)).reduce((a, t) => a + t.amount, 0) * 100) / 100;
    total += got;
    schedule.push({ month, planned, received: got });
  }
  return { total: Math.round(total * 100) / 100, schedule };
}
