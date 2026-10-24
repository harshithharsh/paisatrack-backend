const MISSING = new Set(['', '-', '--', 'na', 'n/a', 'nan', 'null', 'none', 'unknown', 'undefined']);

/** Parse numbers like 1234.5, "₹1,23,456.78", "12.5%", "-₹200". Returns null for missing/unparseable. */
export function toNumber(value: unknown): number | null {
  if (value === null || value === undefined) return null;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (typeof value === 'object') {
    const obj = value as Record<string, unknown>;
    for (const key of ['value', 'amount', 'val']) {
      if (key in obj) return toNumber(obj[key]);
    }
    return null;
  }
  if (typeof value !== 'string') return null;
  const s = value.trim();
  if (MISSING.has(s.toLowerCase())) return null;
  const cleaned = s.replace(/[₹$,\s%]|INR|Rs\.?/gi, '');
  if (!/^[-+]?\d*\.?\d+(e[-+]?\d+)?$/i.test(cleaned)) return null;
  const n = Number(cleaned);
  return Number.isFinite(n) ? n : null;
}

export function round(n: number, dp = 2): number {
  const f = 10 ** dp;
  return Math.round((n + Number.EPSILON) * f) / f;
}

/** Division that returns null instead of Infinity/NaN for zero or missing denominators. */
export function safePct(numerator: number | null, denominator: number | null): number | null {
  if (numerator === null || denominator === null || denominator <= 0) return null;
  return round((numerator / denominator) * 100, 2);
}
