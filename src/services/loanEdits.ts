import { z } from 'zod';
import type { LiabilitiesReport, Liability } from '../domain/types.js';
import { statusKey } from '../domain/types.js';
import type { Snapshot, UserRepository } from '../repositories/types.js';

export const LOAN_EDITS_KEY = 'liabilities:edits';

/**
 * What you set on a loan yourself, by statusKey ('manual:<id>' or 'indmoney:loan:<name>').
 * - loanAmount: how much was borrowed, for reference (totals keep using what is outstanding).
 * - loanType: e.g. "Gold loan"; shown instead of INDmoney's or your lender text.
 * - interestRate: % a year.
 * - outstanding: synced loans only; replaces INDmoney's figure everywhere (totals, net worth, goals).
 *   Your own loans keep their outstanding on the loan itself.
 */
export interface LoanEdit {
  loanAmount?: number;
  loanType?: string;
  interestRate?: number;
  outstanding?: number;
}

export const loanEditSchema = z.object({
  key: z.string().min(3).max(300),
  loanAmount: z.number().finite().min(0, 'Loan amount can’t be negative').max(1e13).nullable().optional(),
  loanType: z.string().trim().max(60, 'Keep the loan type under 60 characters').nullable().optional(),
  interestRate: z.number().finite().min(0, 'Interest can’t be negative').max(100, 'Interest is a yearly % up to 100').nullable().optional(),
  outstanding: z.number().finite().min(0, 'Outstanding can’t be negative').max(1e13).nullable().optional(),
});

export async function loanEdits(repo: UserRepository): Promise<Record<string, LoanEdit>> {
  try {
    const v = JSON.parse((await repo.getSetting(LOAN_EDITS_KEY)) ?? '{}');
    return v && typeof v === 'object' && !Array.isArray(v) ? v : {};
  } catch {
    return {};
  }
}

/** Saves one loan's edits. A field sent as null (or an empty type) is cleared; a field left out is kept. */
export async function saveLoanEdit(repo: UserRepository, key: string, change: Omit<z.infer<typeof loanEditSchema>, 'key'>) {
  const all = await loanEdits(repo);
  const next: LoanEdit = { ...all[key] };
  for (const field of ['loanAmount', 'loanType', 'interestRate', 'outstanding'] as const) {
    const v = change[field];
    if (v === undefined) continue;
    if (v === null || v === '') delete next[field];
    else (next as Record<string, unknown>)[field] = typeof v === 'number' ? Math.round(v * 100) / 100 : v;
  }
  if (Object.keys(next).length) all[key] = next;
  else delete all[key];
  await repo.setSetting(LOAN_EDITS_KEY, JSON.stringify(all));
  return next;
}

const round = (n: number) => Math.round(n * 100) / 100;

/** A loan row with your edits on it. `reportedAmount` is INDmoney's own figure when you changed the outstanding. */
export function editedLoan<T extends Liability>(l: T, edits: Record<string, LoanEdit>): T & { loanAmount: number | null; interestRate: number | null; loanType: string | null; reportedAmount?: number | null } {
  if (l.kind !== 'loan') return { ...l, loanAmount: null, interestRate: null, loanType: null };
  const e = edits[statusKey(l)] ?? {};
  const synced = l.source !== 'manual';
  const changed = synced && e.outstanding !== undefined && e.outstanding !== l.amount;
  return {
    ...l,
    detail: e.loanType ?? l.detail,
    amount: changed ? e.outstanding! : l.amount,
    loanAmount: e.loanAmount ?? null,
    interestRate: e.interestRate ?? null,
    /** The type you typed (detail shows it, or INDmoney's / your lender text when you haven't). */
    loanType: e.loanType ?? null,
    ...(changed ? { reportedAmount: l.amount } : {}),
  };
}

/** INDmoney's liabilities with your edits applied, and its totals moved by however much you changed. */
export function editReport(report: LiabilitiesReport, edits: Record<string, LoanEdit>): { report: LiabilitiesReport; delta: number } {
  let delta = 0;
  const items = report.items.map((l) => {
    const e = editedLoan(l, edits);
    delta += (e.amount ?? 0) - (l.amount ?? 0);
    return e;
  });
  delta = round(delta);
  const move = (v: number | null) => (v === null ? (delta ? delta : null) : round(v + delta));
  return {
    report: { ...report, items, total: move(report.total), loansTotal: move(report.loansTotal), itemsTotal: move(report.itemsTotal) },
    delta,
  };
}

/** The latest snapshot with your loan edits applied, so every total, net worth and goal uses your outstanding. */
export async function editedSnapshot(repo: UserRepository, snapshot: Snapshot | null): Promise<Snapshot | null> {
  if (!snapshot?.liabilities) return snapshot;
  const edits = await loanEdits(repo);
  if (!Object.keys(edits).length) return snapshot;
  const { report, delta } = editReport(snapshot.liabilities, edits);
  const liabilities = snapshot.summary.liabilities;
  return {
    ...snapshot,
    liabilities: report,
    summary: {
      ...snapshot.summary,
      ...(liabilities ? { liabilities: { ...liabilities, value: round(liabilities.value + delta) } } : {}),
      ...(snapshot.summary.netWorth ? { netWorth: { ...snapshot.summary.netWorth, value: round(snapshot.summary.netWorth.value - delta) } } : {}),
    },
  };
}
