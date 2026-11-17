import type { ManualPrice, PriceKind } from '../domain/manual.js';

/**
 * Market prices for hand-added investments, from free public sources with no key:
 * - stocks and ETFs: Yahoo Finance's chart endpoint (symbols like RELIANCE.NS or 500325.BO);
 * - mutual funds: AMFI's daily NAV file, the official source for every Indian scheme.
 * Only a ticker, a scheme code or the text typed into search is ever sent; never a user, amount or account.
 * Every source is optional: a failure returns null (or the last good value) and never throws.
 */
export interface PriceService {
  quote(kind: PriceKind, ref: string): Promise<ManualPrice | null>;
  search(query: string): Promise<PriceMatch[]>;
}

export interface PriceMatch {
  kind: PriceKind;
  /** Yahoo symbol or AMFI scheme code: what gets stored as the link. */
  ref: string;
  name: string;
  /** "NSE", "BSE" or "Mutual fund". */
  market: string;
}

const YAHOO_CHART = 'https://query1.finance.yahoo.com/v8/finance/chart/';
const YAHOO_SEARCH = 'https://query2.finance.yahoo.com/v1/finance/search';
const AMFI_NAV = 'https://portal.amfiindia.com/spages/NAVAll.txt';
// Yahoo refuses requests without a browser-like agent; this names no person or project.
const HEADERS = { 'User-Agent': 'Mozilla/5.0 (compatible; price-check/1.0)', Accept: 'application/json,text/plain,*/*' };

const MIN = 60 * 1000;
const STOCK_REF = /^[A-Z0-9&._-]{1,30}\.(NS|BO)$/;
const MF_REF = /^\d{1,10}$/;

export const isValidRef = (kind: PriceKind, ref: string) => (kind === 'stock' ? STOCK_REF : MF_REF).test(ref);

/** NSE/BSE cash market, 9:15 to 15:30 IST, Monday to Friday (holidays not known; a closed day just repeats the price). */
export function marketOpen(at: number): boolean {
  const ist = new Date(at + 5.5 * 60 * MIN);
  const day = ist.getUTCDay();
  const minutes = ist.getUTCHours() * 60 + ist.getUTCMinutes();
  return day >= 1 && day <= 5 && minutes >= 9 * 60 + 15 && minutes <= 15 * 60 + 30;
}

interface Nav {
  name: string;
  nav: number;
  date: string;
}

/** "15-Nov-2026" → ISO date at 00:00 IST. */
function amfiDate(d: string): string | null {
  const m = /^(\d{2})-([A-Za-z]{3})-(\d{4})$/.exec(d.trim());
  if (!m) return null;
  const month = ['jan', 'feb', 'mar', 'apr', 'may', 'jun', 'jul', 'aug', 'sep', 'oct', 'nov', 'dec'].indexOf(m[2].toLowerCase());
  if (month < 0) return null;
  return new Date(Date.UTC(Number(m[3]), month, Number(m[1])) - 5.5 * 60 * MIN).toISOString();
}

/**
 * Parses AMFI's NAVAll.txt: scheme lines between fund-house headings. Two layouts are in use:
 * `code;isin;isin;name;nav;date` and (since 2026) `code;isin;isin;name;plan;option;nav;date`.
 * NAV and date are always the last two fields; plan and option, when present, are added to the name.
 */
export function parseNavAll(text: string): Map<string, Nav> {
  const out = new Map<string, Nav>();
  for (const line of text.split(/\r?\n/)) {
    const parts = line.split(';').map((p) => p.trim());
    if (parts.length < 6 || !MF_REF.test(parts[0])) continue;
    const nav = Number(parts[parts.length - 2]);
    const date = amfiDate(parts[parts.length - 1]);
    if (!(nav > 0) || !date) continue;
    const extra = parts.slice(4, parts.length - 2).filter((p) => p && p !== '-' && !parts[3].includes(p));
    out.set(parts[0], { name: [parts[3], ...extra].join(' - '), nav, date });
  }
  return out;
}

export function createPriceService({ fetcher = fetch, now = Date.now }: { fetcher?: typeof fetch; now?: () => number } = {}): PriceService {
  const stocks = new Map<string, { price: ManualPrice; at: number }>();
  let navs: { map: Map<string, Nav>; at: number } | null = null;
  let navLoad: Promise<void> | null = null;

  const get = async (url: string, ms: number) => {
    const res = await fetcher(url, { headers: HEADERS, signal: AbortSignal.timeout(ms) });
    if (!res.ok) throw new Error(`HTTP ${res.status}`);
    return res;
  };

  // During market hours a stock price is good for 5 minutes; outside them, for an hour.
  const stockTtl = () => (marketOpen(now()) ? 5 * MIN : 60 * MIN);

  async function stockQuote(symbol: string): Promise<ManualPrice | null> {
    const hit = stocks.get(symbol);
    if (hit && now() - hit.at < stockTtl()) return hit.price;
    try {
      const res = await get(`${YAHOO_CHART}${encodeURIComponent(symbol)}?range=1d&interval=1d`, 6000);
      const body = (await res.json()) as { chart?: { result?: { meta?: Record<string, unknown> }[] } };
      const meta = body.chart?.result?.[0]?.meta ?? {};
      const price = Number(meta.regularMarketPrice);
      if (!(price > 0)) throw new Error('No price');
      const prev = Number(meta.chartPreviousClose ?? meta.previousClose);
      const time = Number(meta.regularMarketTime);
      const quote: ManualPrice = {
        lastPrice: price,
        prevClose: prev > 0 ? prev : null,
        priceAt: new Date(time > 0 ? time * 1000 : now()).toISOString(),
      };
      stocks.set(symbol, { price: quote, at: now() });
      return quote;
    } catch {
      return hit?.price ?? null;
    }
  }

  // The NAV file (~2 MB) is fetched at most every 3 hours and shared by every lookup and search.
  async function loadNavs(): Promise<Map<string, Nav> | null> {
    if (navs && now() - navs.at < 180 * MIN) return navs.map;
    navLoad ??= (async () => {
      try {
        const map = parseNavAll(await (await get(AMFI_NAV, 15000)).text());
        if (map.size) navs = { map, at: now() };
      } catch {
        // Keep the last file; try again on the next lookup.
      }
    })().finally(() => (navLoad = null));
    await navLoad;
    return navs?.map ?? null;
  }

  async function mfQuote(code: string): Promise<ManualPrice | null> {
    const n = (await loadNavs())?.get(code);
    // AMFI's file has today's NAV only, so the day's change is not known for funds.
    return n ? { lastPrice: n.nav, prevClose: null, priceAt: n.date } : null;
  }

  async function searchStocks(q: string): Promise<PriceMatch[]> {
    try {
      const url = `${YAHOO_SEARCH}?q=${encodeURIComponent(q)}&quotesCount=12&newsCount=0&listsCount=0&enableFuzzyQuery=false`;
      const body = (await (await get(url, 5000)).json()) as { quotes?: Record<string, unknown>[] };
      return (body.quotes ?? [])
        .filter((x) => typeof x.symbol === 'string' && STOCK_REF.test(x.symbol) && ['EQUITY', 'ETF'].includes(String(x.quoteType)))
        .map((x) => ({
          kind: 'stock' as const,
          ref: x.symbol as string,
          name: String(x.longname ?? x.shortname ?? x.symbol),
          market: (x.symbol as string).endsWith('.NS') ? 'NSE' : 'BSE',
        }));
    } catch {
      return [];
    }
  }

  async function searchFunds(q: string): Promise<PriceMatch[]> {
    const map = await loadNavs();
    if (!map) return [];
    const words = q.toLowerCase().split(/\s+/).filter(Boolean);
    const out: PriceMatch[] = [];
    for (const [code, n] of map) {
      const name = n.name.toLowerCase();
      if (words.every((w) => name.includes(w))) out.push({ kind: 'mf', ref: code, name: n.name, market: 'Mutual fund' });
      if (out.length >= 15) break;
    }
    return out;
  }

  return {
    quote: (kind, ref) => (!isValidRef(kind, ref) ? Promise.resolve(null) : kind === 'stock' ? stockQuote(ref) : mfQuote(ref)),
    async search(query) {
      const q = query.trim().slice(0, 60);
      if (q.length < 2) return [];
      const [s, f] = await Promise.all([searchStocks(q), searchFunds(q)]);
      return [...s, ...f];
    },
  };
}
