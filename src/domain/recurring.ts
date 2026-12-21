/**
 * Recurring payments: money that goes out (rent, EMIs, subscriptions) or comes in (salary, rent received) every month.
 * Each month starts not paid / not received; marking it records a payment for that month, so the status resets on its
 * own when a new month begins. Kept apart from budget transactions and from every total.
 */
export type RecurringDirection = 'out' | 'in';

export interface RecurringPayment {
  /** The month it was for, YYYY-MM. */
  month: string;
  /** When it was paid or received, YYYY-MM-DD. */
  date: string;
  amount: number;
}

export interface RecurringItem {
  id: number;
  direction: RecurringDirection;
  name: string;
  /** The usual monthly amount in ₹. */
  amount: number;
  /** Day of the month it is due (1–31; short months use their last day). */
  day: number;
  /** The month it was added, YYYY-MM (missing on ones added before this was kept). */
  since?: string;
  payments: RecurringPayment[];
}

export interface RecurringStore {
  nextId: number;
  items: RecurringItem[];
}

export interface RecurringView {
  id: number;
  direction: RecurringDirection;
  name: string;
  amount: number;
  day: number;
  /** Due date in the month asked for. */
  dueDate: string;
  /** This month's payment, if made. */
  paid: RecurringPayment | null;
  /** Not paid and past its due date (only for the current month or earlier). */
  overdue: boolean;
  /** Months in a row paid, ending this month (or last month while this one is still to pay). */
  streak: number;
  /** How many months were paid in all, and their total. */
  count: number;
  total: number;
}

const pad = (n: number) => String(n).padStart(2, '0');

export function shiftMonth(month: string, by: number): string {
  const [y, m] = month.split('-').map(Number);
  const d = new Date(Date.UTC(y, m - 1 + by, 1));
  return `${d.getUTCFullYear()}-${pad(d.getUTCMonth() + 1)}`;
}

export function dueDate(month: string, day: number): string {
  const [y, m] = month.split('-').map(Number);
  const last = new Date(Date.UTC(y, m, 0)).getUTCDate();
  return `${month}-${pad(Math.min(day, last))}`;
}

export function streakOf(payments: RecurringPayment[], month: string): number {
  const months = new Set(payments.map((p) => p.month));
  let m = months.has(month) ? month : shiftMonth(month, -1);
  let n = 0;
  while (months.has(m)) {
    n += 1;
    m = shiftMonth(m, -1);
  }
  return n;
}

export function viewOf(item: RecurringItem, month: string, today: string): RecurringView {
  const due = dueDate(month, item.day);
  const upTo = item.payments.filter((p) => p.month <= month);
  const paid = item.payments.find((p) => p.month === month) ?? null;
  return {
    id: item.id,
    direction: item.direction,
    name: item.name,
    amount: item.amount,
    day: item.day,
    dueDate: due,
    paid,
    overdue: !paid && today > due,
    streak: streakOf(upTo, month),
    count: upTo.length,
    total: Math.round(upTo.reduce((t, p) => t + p.amount, 0) * 100) / 100,
  };
}

/** Reads the saved store, tolerating anything malformed as empty. */
export function parseStore(raw: string | null): RecurringStore {
  try {
    const v = JSON.parse(raw ?? 'null');
    if (v && Array.isArray(v.items) && Number.isInteger(v.nextId)) return v as RecurringStore;
  } catch {
    /* fall through */
  }
  return { nextId: 1, items: [] };
}
