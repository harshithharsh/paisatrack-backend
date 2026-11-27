import { CURRENCIES, type InrRates } from '../domain/budget.js';

/** A USD → INR rate and when the source last updated it. */
export interface FxQuote {
  rate: number;
  asOf: string | null;
}

/** INR per one unit of each Budget currency, and when the source last updated them. */
export interface FxTable {
  rates: InrRates;
  asOf: string | null;
}

export interface FxService {
  /** null when no rate has ever been fetched (the source is unreachable and nothing is cached). */
  usdInr(): Promise<FxQuote | null>;
  /** Every Budget currency in INR; null like `usdInr`. */
  inrRates(): Promise<FxTable | null>;
}

const SOURCE = 'https://open.er-api.com/v6/latest/USD';

const round = (n: number, places: number) => Math.round(n * 10 ** places) / 10 ** places;

/**
 * Exchange rates from a free public rates feed (no key; one request for the whole table, never any user data).
 * The feed is quoted against USD, so X → INR is INR-per-USD ÷ X-per-USD. Cached for `ttlMs`; if a refresh fails
 * the last good table is used, however old.
 */
export function createFxService({ fetcher = fetch, ttlMs = 6 * 60 * 60 * 1000, now = Date.now }: {
  fetcher?: typeof fetch;
  ttlMs?: number;
  now?: () => number;
} = {}): FxService {
  let cached: { table: FxTable; at: number } | null = null;
  let inflight: Promise<FxTable | null> | null = null;

  const refresh = async (): Promise<FxTable | null> => {
    try {
      const res = await fetcher(SOURCE, { signal: AbortSignal.timeout(5000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const body = (await res.json()) as { result?: string; rates?: Record<string, number>; time_last_update_utc?: string };
      const inrPerUsd = body.rates?.INR;
      if (body.result !== 'success' || typeof inrPerUsd !== 'number' || !(inrPerUsd > 0)) throw new Error('No INR rate in response');
      const rates: InrRates = { INR: 1 };
      for (const c of CURRENCIES) {
        const perUsd = c === 'USD' ? 1 : body.rates?.[c];
        if (c !== 'INR' && typeof perUsd === 'number' && perUsd > 0) rates[c] = round(inrPerUsd / perUsd, 4);
      }
      const asOf = body.time_last_update_utc ? new Date(body.time_last_update_utc).toISOString() : null;
      cached = { table: { rates, asOf }, at: now() };
    } catch {
      // Keep whatever we had; a missing rate only hides the ₹ equivalent of foreign balances.
    }
    return cached?.table ?? null;
  };

  const inrRates = async () => {
    if (cached && now() - cached.at < ttlMs) return cached.table;
    inflight ??= refresh().finally(() => (inflight = null));
    return inflight;
  };

  return {
    inrRates,
    async usdInr() {
      const table = await inrRates();
      const rate = table?.rates.USD;
      return rate ? { rate, asOf: table.asOf } : null;
    },
  };
}
