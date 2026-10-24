import { createHash } from 'node:crypto';
import { computeProfitLoss, computeReturnPct } from '../domain/calculations.js';
import { round } from '../domain/numbers.js';
import type { Holding } from '../domain/types.js';
import type { UpstoxHolding } from './client.js';

const num = (v: unknown) => (typeof v === 'number' && Number.isFinite(v) ? v : null);

/**
 * Upstox long-term holdings as Holdings. Cost = average_price × quantity, which INDmoney does not
 * get from Upstox. Value = last_price × quantity; day change = (last_price − close_price) × quantity.
 * Holdings with no quantity are skipped (fully sold, only T1 pending, etc.).
 */
export function upstoxToHoldings(rows: UpstoxHolding[]): Holding[] {
  const out: Holding[] = [];
  for (const r of rows) {
    const qty = num(r.quantity);
    if (!qty || qty <= 0) continue;
    const avg = num(r.average_price);
    const last = num(r.last_price);
    const close = num(r.close_price);
    const symbol = r.trading_symbol ?? r.tradingsymbol ?? null;
    const name = (r.company_name ?? symbol ?? r.isin ?? 'Upstox holding').trim();
    const invested = avg !== null && avg > 0 ? round(avg * qty, 2) : null;
    const current = last !== null ? round(last * qty, 2) : null;
    const profitLoss = computeProfitLoss(current, invested);
    out.push({
      id: createHash('sha1').update(`upstox|${r.isin ?? symbol ?? name}|${r.exchange ?? ''}`).digest('hex').slice(0, 12),
      assetName: name,
      assetType: 'Indian Stocks',
      symbol,
      broker: 'Upstox',
      currency: 'INR',
      currencyAssumed: false,
      quantity: qty,
      investedAmount: invested,
      currentValue: current,
      profitLoss,
      returnPct: computeReturnPct(profitLoss, invested),
      dayChange: last !== null && close !== null ? round((last - close) * qty, 2) : null,
      source: 'upstox',
    });
  }
  return out;
}

export const isUpstoxBroker = (broker: string | null) => (broker ?? '').trim().toLowerCase() === 'upstox';
