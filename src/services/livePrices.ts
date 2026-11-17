import { valueAt, type ManualInvestment } from '../domain/manual.js';
import { logger } from '../logger.js';
import type { Repository, UserRepository } from '../repositories/types.js';
import type { PriceService } from './prices.js';

/** Per-user switch. Anything but 'off' means on, so live prices are on by default. */
export const LIVE_PRICES_KEY = 'prices:live';

export async function livePricesOn(repo: UserRepository): Promise<boolean> {
  return (await repo.getSetting(LIVE_PRICES_KEY)) !== 'off';
}

const linked = (m: ManualInvestment) => !!(m.priceKind && m.priceRef && m.quantity && m.quantity > 0);

/**
 * Fetches prices for one user's linked investments and saves any that changed (price and the value it gives).
 * Unlinked investments, and any whose price can't be fetched, keep their saved value. Returns how many changed.
 */
export async function refreshUserPrices(repo: UserRepository, prices: PriceService, onlyId?: number): Promise<number> {
  const items = (await repo.listManualInvestments()).filter((m) => linked(m) && (onlyId === undefined || m.id === onlyId));
  let changed = 0;
  await Promise.all(
    items.map(async (m) => {
      const q = await prices.quote(m.priceKind!, m.priceRef!);
      if (!q) return;
      const currentValue = valueAt(m.quantity!, q.lastPrice);
      if (q.lastPrice === m.lastPrice && q.priceAt === m.priceAt && currentValue === m.currentValue) return;
      if (await repo.setManualPrice(m.id, { ...q, currentValue })) changed++;
    }),
  );
  return changed;
}

/**
 * Keeps linked investments current while the server runs: every `everyMs`, for each user who has any and hasn't
 * turned live prices off. The price service decides when to actually call out (5 min in market hours, else hourly;
 * NAVs every 3 hours). Returns a function that stops it.
 */
export function startPriceRefresher({ repo, prices, everyMs = 5 * 60 * 1000 }: {
  repo: Pick<Repository, 'usersWithPricedInvestments' | 'forUser'>;
  prices: PriceService;
  everyMs?: number;
}): () => void {
  let running = false;
  const tick = async () => {
    if (running) return;
    running = true;
    try {
      let changed = 0;
      for (const id of await repo.usersWithPricedInvestments()) {
        const user = repo.forUser(id);
        if (await livePricesOn(user)) changed += await refreshUserPrices(user, prices);
      }
      if (changed) logger.info('Live prices updated', { investments: changed });
    } catch (err) {
      logger.warn('Live price refresh failed', { error: err instanceof Error ? err.message : String(err) });
    } finally {
      running = false;
    }
  };
  const first = setTimeout(tick, 20 * 1000);
  const timer = setInterval(tick, everyMs);
  return () => {
    clearTimeout(first);
    clearInterval(timer);
  };
}
