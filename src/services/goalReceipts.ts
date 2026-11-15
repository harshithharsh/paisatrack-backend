import { monthOf } from '../domain/budget.js';
import type { Goal, GoalScheduleMonth } from '../domain/goals.js';
import type { UserRepository } from '../repositories/types.js';

const nextMonth = (m: string) => {
  const [y, mo] = m.split('-').map(Number);
  return mo === 12 ? `${y + 1}-01` : `${y}-${String(mo + 1).padStart(2, '0')}`;
};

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
