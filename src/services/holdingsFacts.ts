import type { DataSource } from '../domain/types.js';
import type { UserRepository } from '../repositories/types.js';
import { portfolioView, type PortfolioView } from './portfolioView.js';

const r0 = (n: number | null | undefined) => (n == null || !Number.isFinite(n) ? null : Math.round(n));
const r1 = (n: number | null | undefined) => (n == null || !Number.isFinite(n) ? null : Math.round(n * 10) / 10);

/**
 * Every holding the user has, for Rupa: synced from INDmoney and Upstox and added by hand, the same list the
 * Investments page shows (hidden holdings left out). Largest first, with totals and the split by asset type, so Rupa
 * can discuss any fund, stock or class by name. `assetType` narrows the list (e.g. "Mutual Funds").
 */
export async function holdingsFacts(repo: UserRepository, dataSource: DataSource, assetType?: string, shared?: PortfolioView) {
  const view = shared ?? (await portfolioView(repo, dataSource));
  if (!view.available) return null;
  const s = view.summary;
  const total = s.totalCurrentValue ?? 0;
  const want = assetType?.trim().toLowerCase();
  const list = view.holdings
    .filter((h) => !want || h.assetType.toLowerCase().includes(want))
    .sort((a, b) => (b.currentValue ?? 0) - (a.currentValue ?? 0))
    .map((h) => ({
      name: h.assetName,
      assetType: h.assetType,
      broker: h.broker,
      source: h.source ?? 'indmoney',
      currency: h.currency,
      units: h.quantity,
      invested: r0(h.investedAmount),
      current: r0(h.currentValue),
      gain: r0(h.profitLoss),
      returnPct: r1(h.returnPct),
      dayChange: r0(h.dayChange ?? null),
      sharePct: h.currency === 'INR' && h.currentValue !== null && total > 0 ? r1((h.currentValue / total) * 100) : null,
      ...(h.lastPrice != null ? { livePrice: h.lastPrice, priceAt: h.priceAt ?? null } : {}),
    }));
  return {
    figuresAsOf: view.snapshot?.capturedAt ?? null,
    totals: {
      current: r0(s.totalCurrentValue), invested: r0(s.totalInvested), gain: r0(s.totalProfitLoss), returnPct: r1(s.returnPct),
      holdings: view.holdings.length,
    },
    byAssetType: view.allocation.map((a) => ({ type: a.assetType, value: r0(a.currentValue), sharePct: r1(a.percentage) })),
    ...(want ? { filter: assetType, matching: list.length } : {}),
    holdings: list,
    notes: [
      'Amounts are in rupees. Holdings in other currencies are listed but left out of the totals and shares.',
      'invested, gain and returnPct are null when the cost is not known.',
    ],
  };
}
