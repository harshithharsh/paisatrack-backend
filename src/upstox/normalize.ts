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

/** Name words for matching: lower case, no punctuation, without words that only say "company". */
const STOP = new Set(['ltd', 'limited', 'l', 'the', 'and', 'co', 'company', 'inc']);
const words = (name: string) => name.toLowerCase().replace(/[^a-z0-9 ]+/g, ' ').split(/\s+/).filter((w) => w && !STOP.has(w));

/**
 * How many leading words two names share, where a short form counts ("fin" ~ "finance", "corp" ~ "corporation"):
 * "INDIAN RAILWAY FIN CORP L" and "Indian Railway Finance Corporation Ltd" share 4.
 */
export function nameScore(a: string, b: string): number {
  const x = words(a);
  const y = words(b);
  let n = 0;
  while (n < x.length && n < y.length && (x[n].startsWith(y[n]) || y[n].startsWith(x[n]))) n++;
  return n;
}

/**
 * Applies a stored Upstox copy. INDmoney's Upstox rows keep INDmoney's fresh value and quantity and get the purchase
 * cost (average price × units) from the copy. A row matches on its name (at least 2 leading words, or the whole of a
 * one-word name), or failing that on being the only one with the same number of units. Upstox holdings INDmoney
 * doesn't report at all are added from the copy, valued at the copy's prices (sync again to update them).
 */
export function applyUpstoxCost(holdings: Holding[], stored: UpstoxHolding[]): { holdings: Holding[]; replaced: number; added: number } {
  const pool = upstoxToHoldings(stored);
  const used = new Set<number>();
  let replaced = 0;
  const out = holdings.map((h) => {
    if (!isUpstoxBroker(h.broker)) return h;
    const scored = pool
      .map((u, i) => ({ i, u, s: nameScore(h.assetName, u.assetName), sym: !!u.symbol && !!h.symbol && u.symbol === h.symbol }))
      .filter((c) => !used.has(c.i));
    const byName = scored
      .filter((c) => c.sym || c.s >= Math.min(2, words(h.assetName).length, words(c.u.assetName).length))
      .sort((a, b) => Number(b.sym) - Number(a.sym) || b.s - a.s);
    const sameUnits = scored.filter((c) => c.u.quantity !== null && c.u.quantity === h.quantity);
    const match = byName[0] ?? (sameUnits.length === 1 ? sameUnits[0] : undefined);
    if (!match) return h;
    const avg = match.u.investedAmount !== null && match.u.quantity ? match.u.investedAmount / match.u.quantity : null;
    if (avg === null) return h;
    used.add(match.i);
    replaced++;
    const qty = h.quantity ?? match.u.quantity;
    const invested = qty ? round(avg * qty, 2) : null;
    const profitLoss = computeProfitLoss(h.currentValue, invested);
    return { ...h, investedAmount: invested, profitLoss, returnPct: computeReturnPct(profitLoss, invested), symbol: h.symbol ?? match.u.symbol };
  });
  // The rest are only in Upstox. Their day change is from the sync day, so it isn't shown.
  const extra = pool.filter((_, i) => !used.has(i)).map((u) => ({ ...u, dayChange: null }));
  return { holdings: [...out, ...extra], replaced, added: extra.length };
}
