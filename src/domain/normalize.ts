import { createHash } from 'node:crypto';
import { computeProfitLoss, computeReturnPct } from './calculations.js';
import { toNumber } from './numbers.js';
import type { Holding, LiabilitiesReport, Liability, NormalizationReport } from './types.js';

/**
 * INDmoney does not publish response schemas for its MCP tools, so holdings are located by
 * field names rather than a fixed path. Every alias below maps a source field to one of our
 * fields; anything not matched is reported back as "unmapped" so it can be checked against
 * the live response. Nothing is inferred beyond these direct mappings.
 */
const ALIASES = {
  name: ['investment', 'name', 'assetname', 'instrumentname', 'schemename', 'fundname', 'stockname', 'securityname',
    'companyname', 'displayname', 'title', 'holdingname'],
  symbol: ['investmentcode', 'symbol', 'ticker', 'indkey', 'isin', 'tradingsymbol', 'nsesymbol', 'bsecode'],
  assetType: ['assetclass', 'assettype', 'asset', 'instrumenttype', 'category', 'holdingtype', 'segment', 'type'],
  quantity: ['totalunits', 'units', 'quantity', 'qty', 'shares', 'unitsheld', 'balanceunits'],
  dayChange: ['onedaychange', 'daychange'],
  invested: ['investedamount', 'invested', 'investedvalue', 'investmentvalue', 'investmentamount', 'costvalue',
    'totalinvested', 'buyvalue', 'costbasis', 'investedamt'],
  current: ['currentvalue', 'marketvalue', 'currentamount', 'presentvalue', 'currentval', 'value', 'valuation'],
  broker: ['broker', 'brokername', 'platform', 'source', 'account', 'accountname'],
  currency: ['currency', 'ccy', 'currencycode'],
} as const;

/** Fields the source may send that we intentionally do not use (we recompute P&L ourselves). */
const KNOWN_IGNORED = ['pnl', 'profitloss', 'gain', 'pnlpercent', 'pnlpct', 'returnpercent', 'gainpercent', 'xirr',
  'unitprice', 'ltp', 'nav', 'price', 'currentprice', 'avgprice', 'averageprice', 'buyprice', 'id',
  'daychangepercent', 'sector', 'marketcap', 'logo', 'icon', 'percentage', 'weight', 'allocation',
  // INDmoney networth_holdings fields we deliberately do not use:
  'totalpnl', 'holdingpercent', 'onedaychangepercentage', 'assetclassl2',
  'investedvalueusd', 'currentvalueusd', 'onedaychangeusd', 'pnlper'];

/** Brokers INDmoney itself operates; anything else named is a linked external broker. */
const INDMONEY_BROKERS = new Set(['indmoney', 'indstocks']);
export const isLinkedBroker = (broker: string | null) => !!broker && !INDMONEY_BROKERS.has(broker.trim().toLowerCase());

/** Display names for INDmoney's asset_type codes (networth_holdings enum). */
export const INDMONEY_ASSET_LABELS: Record<string, string> = {
  IND_STOCK: 'Indian Stocks', MF: 'Mutual Funds', US_STOCK: 'US Stocks', BOND: 'Bonds', EPF: 'EPF', NPS: 'NPS',
  SA: 'Savings Accounts', FD: 'Fixed Deposits', CRYPTO: 'Crypto', INSURANCE: 'Insurance', VEHICLE: 'Vehicles',
  RE: 'Real Estate', RD: 'Recurring Deposits', AIF: 'AIF', PMS: 'PMS', PPF: 'PPF',
};

/** networth_snapshot uses some codes networth_holdings does not accept under the same name. */
export const SNAPSHOT_TO_HOLDINGS_CODE: Record<string, string> = { STOCK: 'IND_STOCK' };

/** Labels for snapshot-only codes that have no networth_holdings equivalent. */
const SNAPSHOT_ONLY_LABELS: Record<string, string> = {
  STOCK: 'Indian Stocks', GOLD: 'Gold', OTHERS: 'Others', CASH_INVESTMENTS: 'Cash Investments',
  STRUCTURED_BONDS: 'Structured Bonds',
};

export const assetLabel = (code: string) =>
  INDMONEY_ASSET_LABELS[SNAPSHOT_TO_HOLDINGS_CODE[code] ?? code] ?? SNAPSHOT_ONLY_LABELS[code] ?? humanize(code.toLowerCase());

/**
 * For asset types where INDmoney gives no row-level holdings, turn the snapshot's per-asset-type
 * totals (investments[]) into one clearly named row each, so portfolio totals stay complete.
 * `coveredSnapshotCodes` are the snapshot codes that already produced row-level holdings.
 */
export function snapshotTotalsAsInputs(snapshotPayload: unknown, coveredSnapshotCodes: Set<string>): HoldingsInput[] {
  if (!isPlainObject(snapshotPayload) || !Array.isArray(snapshotPayload.investments)) return [];
  return snapshotPayload.investments
    .filter(isPlainObject)
    .filter((r) => typeof r.asset_type === 'string' && !coveredSnapshotCodes.has(r.asset_type))
    .map((r) => {
      const label = assetLabel(r.asset_type as string);
      return {
        assetType: label,
        payload: [{ investment: `${label} (total, no position detail)`, invested_amount: r.invested_value, market_value: r.current_value }],
      };
    });
}

/** One tool response, optionally with the asset type it was requested for. */
export interface HoldingsInput {
  payload: unknown;
  assetType?: string;
}

type Field = keyof typeof ALIASES;
const normKey = (k: string) => k.toLowerCase().replace(/[^a-z0-9]/g, '');

function pick(obj: Record<string, unknown>, field: Field): { key: string; value: unknown } | null {
  const keys = Object.keys(obj);
  for (const alias of ALIASES[field]) {
    const key = keys.find((k) => normKey(k) === alias);
    if (key !== undefined && obj[key] !== null && obj[key] !== undefined && obj[key] !== '') {
      return { key, value: obj[key] };
    }
  }
  return null;
}

const isPlainObject = (v: unknown): v is Record<string, unknown> =>
  typeof v === 'object' && v !== null && !Array.isArray(v);

function looksLikeHolding(o: Record<string, unknown>): boolean {
  const hasIdentity = pick(o, 'name') !== null || pick(o, 'symbol') !== null;
  const hasAmount = pick(o, 'current') !== null || pick(o, 'invested') !== null || pick(o, 'quantity') !== null;
  return hasIdentity && hasAmount;
}

const humanize = (s: string) =>
  s.replace(/[_-]+/g, ' ').replace(/([a-z])([A-Z])/g, '$1 $2').trim().replace(/\b\w/g, (c) => c.toUpperCase());

interface RawRow {
  row: Record<string, unknown>;
  contextType: string | null;
}

/** Walk the payload and collect arrays whose items look like holdings. */
function collectRows(node: unknown, contextType: string | null, out: RawRow[], depth = 0): void {
  if (depth > 8) return;
  if (Array.isArray(node)) {
    const objects = node.filter(isPlainObject);
    const matches = objects.filter(looksLikeHolding);
    if (matches.length > 0 && matches.length >= objects.length / 2) {
      for (const row of matches) out.push({ row, contextType });
      return;
    }
    for (const item of node) collectRows(item, contextType, out, depth + 1);
    return;
  }
  if (!isPlainObject(node)) return;
  const ownType = pick(node, 'assetType');
  const typeHere = ownType && typeof ownType.value === 'string' ? ownType.value : contextType;
  for (const [key, child] of Object.entries(node)) {
    if (typeof child !== 'object' || child === null) continue;
    // A key like "mutual_funds": [...] names the asset class for the rows beneath it.
    const childType = Array.isArray(child) && !ownType ? humanize(key) : typeHere;
    collectRows(child, childType, out, depth + 1);
  }
}

const GENERIC_CONTAINER_KEYS = new Set(['Data', 'Holdings', 'Items', 'Results', 'Rows', 'Positions', 'Result']);

export function normalizeHoldings(
  inputs: HoldingsInput[],
  defaultCurrency = 'INR',
): { holdings: Holding[]; report: NormalizationReport } {
  const rows: (RawRow & { forcedType?: string })[] = [];
  for (const { payload, assetType } of inputs) {
    // A top-level "holdings" array is the only place rows are read from, so sibling lists such as
    // open_orders or derivative_positions are never mistaken for holdings.
    const root = isPlainObject(payload) && Array.isArray(payload.holdings) ? payload.holdings : payload;
    const before = rows.length;
    collectRows(root, null, rows);
    if (assetType) for (let i = before; i < rows.length; i++) rows[i].forcedType = assetType;
  }

  const unmapped = new Set<string>();
  const warnings: string[] = [];
  const mappedAliases = new Set<string>([...Object.values(ALIASES).flat(), ...KNOWN_IGNORED]);

  const seenExact = new Set<string>();
  const byKey = new Map<string, Holding>();
  let duplicatesRemoved = 0;
  let mergedLots = 0;

  let zeroCost = 0;
  let costEqualsValue = 0;
  for (const { row, contextType, forcedType } of rows) {
    for (const k of Object.keys(row)) if (!mappedAliases.has(normKey(k))) unmapped.add(k);

    const exact = JSON.stringify(row);
    if (seenExact.has(exact)) {
      duplicatesRemoved++;
      continue;
    }
    seenExact.add(exact);

    const name = pick(row, 'name')?.value;
    const symbol = pick(row, 'symbol')?.value;
    const rawType = pick(row, 'assetType')?.value;
    const ctx = contextType && !GENERIC_CONTAINER_KEYS.has(contextType) ? contextType : null;
    const assetType =
      forcedType ?? (typeof rawType === 'string' && rawType.trim() ? humanize(rawType) : ctx ?? 'Unclassified');
    const currencyRaw = pick(row, 'currency')?.value;
    const currency = typeof currencyRaw === 'string' && currencyRaw.trim() ? currencyRaw.trim().toUpperCase() : null;
    const brokerRaw = pick(row, 'broker')?.value;

    const h: Holding = {
      id: '',
      assetName: String(name ?? symbol),
      assetType,
      symbol: symbol !== undefined ? String(symbol) : null,
      broker: typeof brokerRaw === 'string' ? brokerRaw : null,
      currency: currency ?? defaultCurrency,
      currencyAssumed: currency === null,
      quantity: toNumber(pick(row, 'quantity')?.value),
      investedAmount: toNumber(pick(row, 'invested')?.value),
      currentValue: toNumber(pick(row, 'current')?.value),
      profitLoss: null,
      returnPct: null,
      dayChange: toNumber(pick(row, 'dayChange')?.value),
    };
    // INDmoney returns invested_amount = 0 when a linked broker does not share cost basis.
    // A zero cost against a positive value is "unknown", not a 100% gain.
    if (h.investedAmount === 0 && h.currentValue !== null && h.currentValue > 0) {
      h.investedAmount = null;
      zeroCost++;
    }
    // For linked brokers (Upstox, HDFC Securities, …) INDmoney also fills invested_amount with the
    // current market value when it has no cost data. An exact match on a market-priced holding at an
    // external broker means "cost unknown", not breakeven.
    if (isLinkedBroker(h.broker) && h.investedAmount !== null && h.currentValue !== null && h.currentValue > 0 &&
        h.investedAmount === h.currentValue) {
      h.investedAmount = null;
      costEqualsValue++;
    }

    const key = [h.assetType, h.symbol ?? h.assetName, h.broker ?? '', h.currency].join('|').toLowerCase();
    h.id = createHash('sha1').update(key).digest('hex').slice(0, 12);

    const existing = byKey.get(key);
    if (existing) {
      // Same instrument, same broker, different numbers: treat as separate lots and add them up.
      // If either lot is missing a value the combined value is unknown, not partial.
      mergedLots++;
      const add = (a: number | null, b: number | null) => (a === null || b === null ? null : a + b);
      existing.quantity = add(existing.quantity, h.quantity);
      existing.investedAmount = add(existing.investedAmount, h.investedAmount);
      existing.currentValue = add(existing.currentValue, h.currentValue);
      existing.dayChange = add(existing.dayChange ?? null, h.dayChange ?? null);
    } else {
      byKey.set(key, h);
    }
  }

  const holdings = [...byKey.values()].map((h) => {
    const profitLoss = computeProfitLoss(h.currentValue, h.investedAmount);
    return { ...h, profitLoss, returnPct: computeReturnPct(profitLoss, h.investedAmount) };
  });

  if (costEqualsValue > 0) {
    warnings.push(
      `${costEqualsValue} holding(s) at linked brokers reported an invested amount equal to today's value (no cost data shared with INDmoney); treated as unknown cost.`,
    );
  }
  if (zeroCost > 0) {
    warnings.push(`${zeroCost} holding(s) reported an invested amount of 0 with a positive value; treated as unknown cost.`);
  }
  const assumed = holdings.filter((h) => h.currencyAssumed).length;
  if (assumed > 0) {
    warnings.push(`${assumed} holding(s) had no currency field; amounts treated as ${defaultCurrency} (INDmoney reports amounts in INR).`);
  }
  const noCost = holdings.filter((h) => h.investedAmount === null).length;
  if (noCost > 0) {
    warnings.push(`${noCost} holding(s) have no invested amount; their P&L and return are unavailable.`);
  }

  return {
    holdings,
    report: {
      holdingsFound: holdings.length,
      duplicatesRemoved,
      mergedLots,
      unmappedFields: [...unmapped].sort(),
      warnings,
    },
  };
}

const NET_WORTH_KEYS = ['networth', 'totalnetworth', 'networthvalue'];
const LIABILITY_KEYS = ['liabilities', 'totalliabilities', 'liability', 'totalliability'];
const CURRENT_TOTAL_KEYS = ['totalcurrentvalue', 'currentvalue'];
const INVESTED_TOTAL_KEYS = ['totalinvested', 'totalinvestedvalue'];

/** Read a top-level-ish scalar the source reports directly (e.g. net worth). Never computed. */
function findReported(node: unknown, keys: string[], depth = 0): number | null {
  if (!isPlainObject(node) || depth > 3) return null;
  for (const [k, v] of Object.entries(node)) {
    if (keys.includes(normKey(k))) {
      // e.g. "liabilities": { "total": 12345, "loans": [...] }
      const n = isPlainObject(v) && 'total' in v ? toNumber(v.total) : toNumber(v);
      if (n !== null) return n;
    }
  }
  for (const v of Object.values(node)) {
    const n = findReported(v, keys, depth + 1);
    if (n !== null) return n;
  }
  return null;
}

/** Read networth_snapshot.liabilities: { total, total_loan_balance, total_credit_card_due, loans[], credit_cards[] }. */
export function extractLiabilities(snapshotPayload: unknown): LiabilitiesReport | null {
  if (!isPlainObject(snapshotPayload) || !isPlainObject(snapshotPayload.liabilities)) return null;
  const l = snapshotPayload.liabilities;
  const text = (v: unknown) => (typeof v === 'string' && v.trim() ? v.trim() : null);
  const items: Liability[] = [];
  const loans = Array.isArray(l.loans) ? l.loans.filter(isPlainObject) : [];
  const cards = Array.isArray(l.credit_cards) ? l.credit_cards.filter(isPlainObject) : [];
  loans.forEach((r, i) => {
    const name = text(r.lender) ?? 'Loan';
    items.push({
      id: createHash('sha1').update(`loan|${i}|${name}`).digest('hex').slice(0, 12),
      kind: 'loan', name, detail: text(r.loan_type), amount: toNumber(r.current_balance), dueDate: null,
    });
  });
  cards.forEach((r, i) => {
    const name = text(r.name) ?? 'Credit card';
    const due = text(r.due_date);
    items.push({
      id: createHash('sha1').update(`card|${i}|${name}`).digest('hex').slice(0, 12),
      kind: 'credit_card', name, detail: text(r.card_variant), amount: toNumber(r.total_due),
      dueDate: due && /^\d{4}-\d{2}-\d{2}/.test(due) ? due.slice(0, 10) : null,
    });
  });
  const known = items.filter((x) => x.amount !== null);
  return {
    currency: 'INR',
    total: toNumber(l.total),
    loansTotal: toNumber(l.total_loan_balance),
    creditCardsTotal: toNumber(l.total_credit_card_due),
    itemsTotal: known.length ? Math.round(known.reduce((a, x) => a + x.amount!, 0) * 100) / 100 : null,
    items,
  };
}

export interface ReportedTotals {
  netWorth: number | null;
  liabilities: number | null;
  totalCurrentValue: number | null;
  totalInvested: number | null;
}

/** Totals INDmoney reports itself in networth_snapshot. Only top-level keys count for the portfolio totals. */
export function extractReportedTotals(snapshotPayload: unknown): ReportedTotals {
  const top = (keys: string[]) => {
    if (!isPlainObject(snapshotPayload)) return null;
    const k = Object.keys(snapshotPayload).find((x) => keys.includes(normKey(x)));
    return k ? toNumber(snapshotPayload[k]) : null;
  };
  return {
    netWorth: findReported(snapshotPayload, NET_WORTH_KEYS),
    liabilities: findReported(snapshotPayload, LIABILITY_KEYS),
    totalCurrentValue: top(CURRENT_TOTAL_KEYS),
    totalInvested: top(INVESTED_TOTAL_KEYS),
  };
}

/** Asset type codes the snapshot says the user holds, e.g. investments[].asset_type. */
export function heldAssetTypes(snapshotPayload: unknown): string[] {
  if (!isPlainObject(snapshotPayload) || !Array.isArray(snapshotPayload.investments)) return [];
  return [
    ...new Set(
      snapshotPayload.investments
        .filter(isPlainObject)
        .map((r) => r.asset_type)
        .filter((t): t is string => typeof t === 'string'),
    ),
  ];
}
