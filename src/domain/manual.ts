import { computeProfitLoss, computeReturnPct } from './calculations.js';
import type { Holding } from './types.js';

export interface ManualInvestmentInput {
  name: string;
  assetType: string;
  quantity: number | null;
  investedAmount: number | null;
  currentValue: number;
}

export interface ManualInvestment extends ManualInvestmentInput {
  id: number;
  createdAt: string;
  updatedAt: string;
}

export const manualHoldingId = (id: number) => `manual-${id}`;

/** A hand-entered investment as a Holding, so every total, chart and goal treats it the same way. */
export function manualToHolding(m: ManualInvestment): Holding {
  const profitLoss = computeProfitLoss(m.currentValue, m.investedAmount);
  return {
    id: manualHoldingId(m.id),
    assetName: m.name,
    assetType: m.assetType,
    symbol: null,
    broker: 'Manual',
    currency: 'INR',
    currencyAssumed: false,
    quantity: m.quantity,
    investedAmount: m.investedAmount,
    currentValue: m.currentValue,
    profitLoss,
    returnPct: computeReturnPct(profitLoss, m.investedAmount),
    source: 'manual',
  };
}
