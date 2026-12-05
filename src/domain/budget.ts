export type BudgetKind = 'income' | 'expense';

export interface BudgetCategory {
  id: number;
  name: string;
  kind: BudgetKind;
  position: number;
}

export interface BudgetItem {
  id: number;
  categoryId: number;
  name: string;
  /** Planned monthly amount (₹) in its first month; later months follow `changes`. */
  planned: number;
  note: string | null;
  position: number;
  /** First month in the plan (YYYY-MM); null = every month. */
  fromMonth: string | null;
  /** Last month in the plan; null = still in it. */
  untilMonth: string | null;
  /** The amount from a month onwards, oldest first. */
  changes: PlanChange[];
}

export interface BudgetItemInput {
  name: string;
  planned: number;
  note: string | null;
}

/** A line's planned amount from a month onwards (until the next change). */
export interface PlanChange {
  /** YYYY-MM */
  from: string;
  planned: number;
}

/**
 * When a line is in the plan and how much: `planned` from its first month, then each change from its month on.
 * A past month keeps the amount it had, whatever is changed later.
 */
export interface BudgetItemSchedule {
  planned: number;
  /** First month the line is in the plan (YYYY-MM); null = every month. */
  fromMonth: string | null;
  /** Last month the line is in the plan; null = still in it. */
  untilMonth: string | null;
  /** Oldest first. */
  changes: PlanChange[];
}

/** The month before YYYY-MM. */
export const prevMonth = (m: string) => {
  const [y, mo] = m.split('-').map(Number);
  return mo === 1 ? `${y - 1}-12` : `${y}-${String(mo - 1).padStart(2, '0')}`;
};

/** Is the line in the plan in month `m`? */
export const activeIn = (s: Pick<BudgetItemSchedule, 'fromMonth' | 'untilMonth'>, m: string) =>
  (s.fromMonth === null || s.fromMonth <= m) && (s.untilMonth === null || s.untilMonth >= m);

/** The line's planned amount in month `m`: the latest change on or before it, else its first amount. */
export function plannedIn(s: Pick<BudgetItemSchedule, 'planned' | 'changes'>, m: string): number {
  let amount = s.planned;
  for (const c of s.changes) if (c.from <= m) amount = c.planned;
  return amount;
}

/** The schedule after setting the amount to `planned` from `from` onwards. Months before `from` keep their amounts. */
export function planFrom(s: BudgetItemSchedule, from: string, planned: number): BudgetItemSchedule {
  // From the line's first month (or before it): the whole line changes, and it starts no later than `from`.
  if (s.fromMonth !== null && from <= s.fromMonth) return { ...s, planned, fromMonth: from, changes: [] };
  const earlier = s.changes.filter((c) => c.from < from);
  const before = plannedIn({ planned: s.planned, changes: earlier }, prevMonth(from));
  return { ...s, changes: before === planned ? earlier : [...earlier, { from, planned }] };
}

/**
 * The schedule after removing the line from `from` onwards, or 'delete' when it was never in an earlier month
 * (nothing in the past depends on it).
 */
export function endFrom(s: BudgetItemSchedule, from: string): BudgetItemSchedule | 'delete' {
  if (s.fromMonth !== null && s.fromMonth >= from) return 'delete';
  return { ...s, untilMonth: prevMonth(from), changes: s.changes.filter((c) => c.from < from) };
}

/** A whole plan, as read from a spreadsheet: categories in order, each with its line items. */
export interface BudgetPlanInput {
  categories: { name: string; kind: BudgetKind; items: BudgetItemInput[] }[];
}

export interface PlanImportResult {
  categories: number;
  items: number;
  /** Lines that already existed (matched by category + name), so their actuals were kept. */
  kept: number;
  /** Lines no longer in the file; they and their actuals were removed. */
  removed: number;
}

/** wallet: money held on a platform before it reaches a bank (e.g. Shutterstock earnings). */
export type AccountKind = 'bank' | 'credit_card' | 'cash' | 'wallet' | 'other';

/** Where the money moved from or to. Matched to INDmoney and manual accounts by name. */
export interface AccountRef {
  kind: AccountKind;
  name: string;
}

/** An account you keep in the Budget, with a balance you type yourself. */
/** Currencies the Budget understands. Totals are always in INR; the amount in the original currency is kept alongside. */
export { ISO_CURRENCIES as CURRENCIES, isCurrency } from './currencies.js';
/** An ISO currency code (INR, SGD, USD…): any of CURRENCIES. */
export type Currency = string;
/** INR per one unit of each currency (INR itself is 1). A missing entry means no rate is available. */
export type InrRates = Partial<Record<Currency, number>>;

export interface BudgetAccountInput {
  kind: AccountKind;
  name: string;
  /** Your own figure, in the account's currency: money in it, or what a card owes. null until you enter it. */
  balance: number | null;
  /** The currency the account holds (a wallet paid in dollars is 'USD', in euros 'EUR'). */
  currency: Currency;
}

export interface StoredBudgetAccount extends BudgetAccountInput {
  id: number;
  balanceUpdatedAt: string | null;
  /** The INDmoney account (or manual card) shown beside it for reference: 'indmoney:<kind>:<name>' or 'manual:<id>'. */
  referenceKey: string | null;
  position: number;
}

export interface BudgetTransactionInput {
  /** YYYY-MM-DD */
  date: string;
  amount: number;
  categoryId: number;
  /** The plan line it belongs to, or null for the category as a whole. */
  itemId: number | null;
  account: AccountRef | null;
  description: string | null;
  /** The currency it was entered in. When not INR, `amount` is the INR value of foreignAmount × fxRate. */
  currency: Currency;
  foreignAmount: number | null;
  /** INR per unit of the foreign currency used for this transaction. */
  fxRate: number | null;
}

export interface BudgetTransaction extends BudgetTransactionInput {
  id: number;
  createdAt: string;
}

/** One of your accounts, by type and name (as on a transaction). */
export interface AccountRef {
  kind: AccountKind;
  name: string;
}

/**
 * Money moved between two of your own accounts: paying a card bill from savings, moving cash to a wallet. Both
 * balances move; it is neither income nor an expense, so budget totals leave it out.
 */
export interface BudgetTransferInput {
  /** YYYY-MM-DD */
  date: string;
  /** INR */
  amount: number;
  from: AccountRef;
  to: AccountRef;
  note: string | null;
}

export interface BudgetTransfer extends BudgetTransferInput {
  id: number;
  createdAt: string;
}

/** One savings account balance at one sync. */
export interface SavingsPoint {
  capturedAt: string;
  accounts: { name: string; balance: number }[];
}

const r2 = (n: number) => Math.round(n * 100) / 100;

/** YYYY-MM for a date in local time. */
export const monthOf = (d: Date) => `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}`;

/**
 * Savings for a month from the app's own sync history: the latest balances in that month, the
 * balances at its start (last sync before the month, else the first sync in it), and the change.
 */
export function savingsForMonth(points: SavingsPoint[], month: string) {
  const sorted = [...points].sort((a, b) => a.capturedAt.localeCompare(b.capturedAt));
  const inMonth = sorted.filter((p) => monthOf(new Date(p.capturedAt)) === month);
  const before = sorted.filter((p) => monthOf(new Date(p.capturedAt)) < month);
  const latest = inMonth.at(-1) ?? null;
  const start = before.at(-1) ?? inMonth[0] ?? null;
  const total = (p: SavingsPoint | null) => (p ? r2(p.accounts.reduce((a, x) => a + x.balance, 0)) : null);
  const latestTotal = total(latest);
  const startTotal = total(start);
  return {
    accounts: latest?.accounts ?? [],
    latestTotal,
    latestAt: latest?.capturedAt ?? null,
    startTotal,
    startAt: start?.capturedAt ?? null,
    /** null until there are two different syncs to compare. */
    change: latestTotal !== null && startTotal !== null && latest !== start ? r2(latestTotal - startTotal) : null,
  };
}
