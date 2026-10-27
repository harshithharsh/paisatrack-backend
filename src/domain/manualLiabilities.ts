import type { Liability } from './types.js';

export type ManualLiabilityKind = 'loan' | 'credit_card' | 'other';

export interface ManualLiabilityInput {
  name: string;
  kind: ManualLiabilityKind;
  /** Bank or lender, optional. */
  lender: string | null;
  /** Outstanding amount (₹). */
  amount: number;
  /** YYYY-MM-DD, optional. */
  dueDate: string | null;
}

export interface ManualLiability extends ManualLiabilityInput {
  id: number;
  createdAt: string;
  updatedAt: string;
}

/** A hand-entered debt in the same shape as INDmoney's liability rows. */
export function manualToLiability(m: ManualLiability): Liability {
  return {
    id: `manual-${m.id}`,
    kind: m.kind,
    name: m.name,
    detail: m.lender,
    amount: m.amount,
    dueDate: m.dueDate,
    source: 'manual',
    manualId: m.id,
  };
}
