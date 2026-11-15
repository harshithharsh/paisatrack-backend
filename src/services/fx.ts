/** A USD → INR rate and when the source last updated it. */
export interface FxQuote {
  rate: number;
  asOf: string | null;
}

export interface FxService {
  /** null when no rate has ever been fetched (the source is unreachable and nothing is cached). */
  usdInr(): Promise<FxQuote | null>;
}

const SOURCE = 'https://open.er-api.com/v6/latest/USD';

/**
 * USD → INR from a free public rates feed (no key; only the currency pair is requested, never any user
 * data). Cached for `ttlMs`; if a refresh fails the last good rate is used, however old.
 */
export function createFxService({ fetcher = fetch, ttlMs = 6 * 60 * 60 * 1000, now = Date.now }: {
  fetcher?: typeof fetch;
  ttlMs?: number;
  now?: () => number;
} = {}): FxService {
  let cached: { quote: FxQuote; at: number } | null = null;
  let inflight: Promise<FxQuote | null> | null = null;

  const refresh = async (): Promise<FxQuote | null> => {
    try {
      const res = await fetcher(SOURCE, { signal: AbortSignal.timeout(5000) });
      if (!res.ok) throw new Error(`HTTP ${res.status}`);
      const body = (await res.json()) as { result?: string; rates?: Record<string, number>; time_last_update_utc?: string };
      const rate = body.rates?.INR;
      if (body.result !== 'success' || typeof rate !== 'number' || !(rate > 0)) throw new Error('No INR rate in response');
      const asOf = body.time_last_update_utc ? new Date(body.time_last_update_utc).toISOString() : null;
      cached = { quote: { rate: Math.round(rate * 10000) / 10000, asOf }, at: now() };
    } catch {
      // Keep whatever we had; a missing rate only hides the ₹ equivalent of dollar balances.
    }
    return cached?.quote ?? null;
  };

  return {
    async usdInr() {
      if (cached && now() - cached.at < ttlMs) return cached.quote;
      inflight ??= refresh().finally(() => (inflight = null));
      return inflight;
    },
  };
}
