/**
 * Fixed deposit terms for a hand-added investment, and the figures that follow from them. Interest follows how Indian
 * banks usually pay on FDs: simple interest for terms under six months, compounded every quarter for longer ones.
 * The figures are estimates; the bank's own statement is what counts.
 */
export interface DepositTerms {
  /** When the deposit was opened (YYYY-MM-DD). Optional: without it the term and amounts can't be worked out. */
  startDate: string | null;
  /** When it matures (YYYY-MM-DD). */
  maturityDate: string;
  /** Interest rate, % a year. */
  interestRate: number;
}

export interface DepositInfo extends DepositTerms {
  /** Length of the deposit in days; null without a start date. */
  termDays: number | null;
  /** Days from today to maturity; 0 or less once it has matured. */
  daysToMaturity: number;
  /** Estimated amount paid out at maturity; null without the invested amount or a start date. */
  maturityValue: number | null;
  /** Estimated value today (interest earned so far); null without the invested amount or a start date. */
  valueToday: number | null;
}

const DAY_MS = 86_400_000;
const round2 = (n: number) => Math.round(n * 100) / 100;

/** Whole days from date a to date b (both YYYY-MM-DD). */
export function daysBetween(a: string, b: string): number {
  return Math.round((Date.parse(`${b}T00:00:00Z`) - Date.parse(`${a}T00:00:00Z`)) / DAY_MS);
}

/** Today's date in India (YYYY-MM-DD). */
export const todayInIndia = (now = Date.now()) => new Date(now + 5.5 * 3_600_000).toISOString().slice(0, 10);

/** What `principal` grows to after `days` at `rate`% a year. */
export function depositValue(principal: number, rate: number, days: number): number {
  if (days <= 0) return round2(principal);
  const value = days < 182 ? principal * (1 + (rate * days) / 36_500) : principal * (1 + rate / 400) ** ((4 * days) / 365);
  return round2(value);
}

export function depositInfo(terms: DepositTerms, principal: number | null, today = todayInIndia()): DepositInfo {
  const termDays = terms.startDate ? daysBetween(terms.startDate, terms.maturityDate) : null;
  const canValue = principal !== null && termDays !== null && terms.startDate !== null;
  const elapsed = canValue ? Math.min(Math.max(daysBetween(terms.startDate!, today), 0), termDays!) : 0;
  return {
    ...terms,
    termDays,
    daysToMaturity: daysBetween(today, terms.maturityDate),
    maturityValue: canValue ? depositValue(principal!, terms.interestRate, termDays!) : null,
    valueToday: canValue ? depositValue(principal!, terms.interestRate, elapsed) : null,
  };
}
