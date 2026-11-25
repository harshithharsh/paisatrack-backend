import type { ManualLiability } from '../domain/manualLiabilities.js';
import type { LoanStatus } from '../domain/types.js';
import type { UserRepository } from '../repositories/types.js';

export const LOAN_STATUS_KEY = 'liabilities:status';

/** Your status for each loan, by statusKey ('manual:<id>' or 'indmoney:loan:<name>'). Missing means Active. */
export async function loanStatuses(repo: UserRepository): Promise<Record<string, LoanStatus>> {
  try {
    const v = JSON.parse((await repo.getSetting(LOAN_STATUS_KEY)) ?? '{}');
    return v && typeof v === 'object' ? v : {};
  } catch {
    return {};
  }
}

/** A loan you added and marked Closed is paid off: it owes ₹0 in every total, goal and net worth. */
export const countedAmount = (m: Pick<ManualLiability, 'id' | 'kind' | 'amount'>, statuses: Record<string, LoanStatus>) =>
  m.kind === 'loan' && statuses[`manual:${m.id}`] === 'closed' ? 0 : m.amount;

/** Your own debts as they count: closed loans at ₹0. The amount you typed is kept, so reopening restores it. */
export async function countedManualLiabilities(repo: UserRepository): Promise<ManualLiability[]> {
  const [rows, statuses] = await Promise.all([repo.listManualLiabilities(), loanStatuses(repo)]);
  return rows.map((m) => ({ ...m, amount: countedAmount(m, statuses) }));
}
