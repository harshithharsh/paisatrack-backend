import { computeProfitLoss, computeReturnPct } from './calculations.js';
import { depositInfo, type DepositTerms } from './deposit.js';
import type { Holding } from './types.js';

export interface ManualInvestmentInput {
  name: string;
  assetType: string;
  quantity: number | null;
  investedAmount: number | null;
  currentValue: number;
  /**
   * Optional market price link: 'stock' (Yahoo symbol such as RELIANCE.NS) or 'mf' (AMFI scheme code).
   * Omitted on an update = keep the current link; null = no link.
   */
  priceKind?: PriceKind | null;
  priceRef?: string | null;
  /** Fixed deposit terms (start, maturity, interest rate). Omitted on an update = keep them; null = none. */
  deposit?: DepositTerms | null;
}

export type PriceKind = 'stock' | 'mf';

/** The last market price saved for a linked investment. */
export interface ManualPrice {
  lastPrice: number;
  prevClose: number | null;
  /** When the source says the price is from (market time or NAV date). */
  priceAt: string;
}

export interface ManualInvestment extends ManualInvestmentInput {
  id: number;
  priceKind: PriceKind | null;
  priceRef: string | null;
  lastPrice: number | null;
  prevClose: number | null;
  priceAt: string | null;
  deposit: DepositTerms | null;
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
    dayChange: dayChangeOf(m),
    source: 'manual',
    ...(m.priceKind && m.priceRef
      ? { symbol: m.priceKind === 'stock' ? m.priceRef : null, priceKind: m.priceKind, lastPrice: m.lastPrice, priceAt: m.priceAt }
      : {}),
    ...(m.deposit ? { deposit: depositInfo(m.deposit, m.investedAmount) } : {}),
  };
}

/** Units × (price − previous close), when a linked investment has both. */
function dayChangeOf(m: ManualInvestment): number | null {
  if (!m.priceKind || m.lastPrice === null || m.prevClose === null || !m.quantity) return null;
  return Math.round(m.quantity * (m.lastPrice - m.prevClose) * 100) / 100;
}

/** Value of a linked investment at a price: units × price, to the paisa. */
export const valueAt = (quantity: number, price: number) => Math.round(quantity * price * 100) / 100;
