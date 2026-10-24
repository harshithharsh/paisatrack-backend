import { describe, expect, it } from 'vitest';
import { extractLiabilities, extractReportedTotals, heldAssetTypes, normalizeHoldings, snapshotTotalsAsInputs } from '../src/domain/normalize.js';

const wrap = (...payloads: unknown[]) => payloads.map((payload) => ({ payload }));

describe('normalizeHoldings', () => {
  it('maps common field names and computes P&L', () => {
    const { holdings, report } = normalizeHoldings(wrap(
      { data: { items: [{ name: 'ABC Fund', asset_class: 'mutual_funds', units: '10', invested_amount: '₹1,000', current_value: 1200, xirr: 12 }] } },
    ));
    expect(holdings).toHaveLength(1);
    expect(holdings[0]).toMatchObject({
      assetName: 'ABC Fund', assetType: 'Mutual Funds', quantity: 10, investedAmount: 1000,
      currentValue: 1200, profitLoss: 200, returnPct: 20, currency: 'INR', currencyAssumed: true,
    });
    expect(report.unmappedFields).toEqual([]);
  });

  it('uses the parent key as asset type when rows lack one', () => {
    const { holdings } = normalizeHoldings(wrap({ us_stocks: [{ ticker: 'AAPL', quantity: 2, currentValue: 500 }] }));
    expect(holdings[0].assetType).toBe('Us Stocks');
    expect(holdings[0].assetName).toBe('AAPL');
  });

  it('drops exact duplicates and merges lots of the same instrument', () => {
    const row = { name: 'X', type: 'Stock', qty: 1, invested: 100, current_value: 110 };
    const { holdings, report } = normalizeHoldings(wrap([row, row, { ...row, qty: 2, invested: 200, current_value: 230 }]));
    expect(report.duplicatesRemoved).toBe(1);
    expect(report.mergedLots).toBe(1);
    expect(holdings).toHaveLength(1);
    expect(holdings[0]).toMatchObject({ quantity: 3, investedAmount: 300, currentValue: 340, profitLoss: 40 });
  });

  it('makes a merged value unknown if any lot is missing it', () => {
    const { holdings } = normalizeHoldings(wrap([
      { name: 'X', invested: 100, current_value: 110 },
      { name: 'X', invested: 'unknown', current_value: 50 },
    ]));
    expect(holdings[0].investedAmount).toBeNull();
    expect(holdings[0].profitLoss).toBeNull();
    expect(holdings[0].currentValue).toBe(160);
  });

  it('keeps explicit currencies and reports unmapped fields', () => {
    const { holdings, report } = normalizeHoldings(wrap([{ name: 'Y', currency: 'usd', current_value: 10, weirdField: 1 }]));
    expect(holdings[0].currency).toBe('USD');
    expect(holdings[0].currencyAssumed).toBe(false);
    expect(report.unmappedFields).toEqual(['weirdField']);
  });

  it('warns about holdings without cost basis', () => {
    const { report } = normalizeHoldings(wrap([{ name: 'Z', current_value: 10 }]));
    expect(report.warnings.some((w) => w.includes('no invested amount'))).toBe(true);
  });

  it('ignores payloads with nothing holding-like', () => {
    expect(normalizeHoldings(wrap({ text: 'hello' }, [1, 2, 3], null)).holdings).toEqual([]);
  });
});

/** Field names as returned by INDmoney's networth_holdings (values invented). */
const indmoneyRow = (o: Record<string, unknown> = {}) => ({
  investment_code: 'ABC', investment: 'ABC Ltd', asset_type: 'STOCK', assetclass_l2: 'Equity',
  invested_amount: 1000, market_value: 1500, holding_percent: 10, total_pnl: 500, pnl_per: 50,
  total_units: 5, unit_price: 300, broker: 'INDstocks', market_cap: 'Large Cap',
  one_day_change: 10, one_day_change_percentage: 0.6, ...o,
});

describe('INDmoney networth_holdings shape', () => {
  it('maps every field and labels rows with the requested asset type', () => {
    const { holdings, report } = normalizeHoldings([
      { payload: { holdings: [indmoneyRow()], asset_summary: { total_value: 1500, invested: 1000 } }, assetType: 'Indian Stocks' },
    ]);
    expect(holdings[0]).toMatchObject({
      assetName: 'ABC Ltd', symbol: 'ABC', assetType: 'Indian Stocks', broker: 'INDstocks',
      quantity: 5, investedAmount: 1000, currentValue: 1500, profitLoss: 500, returnPct: 50,
    });
    expect(report.unmappedFields).toEqual([]);
  });

  it('captures one_day_change (INR) and ignores the USD variant', () => {
    const { holdings, report } = normalizeHoldings([{ payload: { holdings: [indmoneyRow({ one_day_change: 12.5, one_day_change_usd: 0.15 })] } }]);
    expect(holdings[0].dayChange).toBe(12.5);
    expect(report.unmappedFields).toEqual([]);
  });

  it('reads only the holdings array, not open orders or positions', () => {
    const { holdings } = normalizeHoldings([{
      payload: {
        holdings: [indmoneyRow()],
        open_orders: [{ investment: 'Pending Buy', total_units: 10, market_value: 999 }],
        derivative_positions: [{ investment: 'NIFTY FUT', quantity: 50, market_value: 1 }],
      },
      assetType: 'Indian Stocks',
    }]);
    expect(holdings.map((h) => h.assetName)).toEqual(['ABC Ltd']);
  });

  it('treats invested_amount 0 with a positive value as unknown, not 100% profit', () => {
    const { holdings, report } = normalizeHoldings([{ payload: { holdings: [indmoneyRow({ invested_amount: 0 })] } }]);
    expect(holdings[0].investedAmount).toBeNull();
    expect(holdings[0].profitLoss).toBeNull();
    expect(holdings[0].returnPct).toBeNull();
    expect(report.warnings.some((w) => w.includes('invested amount of 0'))).toBe(true);
  });

  it('treats invested = current value at a linked broker as unknown cost, not breakeven', () => {
    const { holdings, report } = normalizeHoldings([{ payload: { holdings: [
      indmoneyRow({ investment: 'IRFC', investment_code: 'I1', broker: 'Upstox', invested_amount: 2084.6, market_value: 2084.6 }),
      indmoneyRow({ investment: 'HDFC Bank', investment_code: 'H1', broker: 'Hdfc Securities', invested_amount: 500, market_value: 500 }),
      indmoneyRow({ investment: 'Own', investment_code: 'O1', broker: 'INDmoney', invested_amount: 700, market_value: 700 }),
      indmoneyRow({ investment: 'Real cost', investment_code: 'R1', broker: 'Upstox', invested_amount: 900, market_value: 1000 }),
      indmoneyRow({ investment: 'EPF', investment_code: null, broker: null, invested_amount: 300, market_value: 300 }),
    ] } }]);
    const byName = Object.fromEntries(holdings.map((h) => [h.assetName, h]));
    expect(byName.IRFC).toMatchObject({ investedAmount: null, profitLoss: null, returnPct: null });
    expect(byName['HDFC Bank'].investedAmount).toBeNull();
    // INDmoney's own broker, real cost data, and non-broker assets are left alone
    expect(byName.Own).toMatchObject({ investedAmount: 700, profitLoss: 0 });
    expect(byName['Real cost']).toMatchObject({ investedAmount: 900, profitLoss: 100 });
    expect(byName.EPF.investedAmount).toBe(300);
    expect(report.warnings.some((w) => w.startsWith('2 holding(s) at linked brokers'))).toBe(true);
  });

  it('uses INR fields for US stocks and ignores the USD duplicates', () => {
    const { holdings, report } = normalizeHoldings([{
      payload: { holdings: [indmoneyRow({ invested_value_usd: 12, current_value_usd: 18 })] },
      assetType: 'US Stocks',
    }]);
    expect(holdings[0].currentValue).toBe(1500);
    expect(report.unmappedFields).toEqual([]);
  });
});

describe('networth_snapshot', () => {
  const snapshot = {
    total_invested: 1000, total_current_value: 2000, total_networth: 1800,
    investments: [{ asset_type: 'MF', current_value: 1500 }, { asset_type: 'IND_STOCK', current_value: 500 }],
    liabilities: { total_loan_balance: 150, total_credit_card_due: 50, total: 200, loans: [] },
  };

  it('reads reported totals, including liabilities.total', () => {
    expect(extractReportedTotals(snapshot)).toEqual({
      netWorth: 1800, liabilities: 200, totalCurrentValue: 2000, totalInvested: 1000,
    });
    expect(extractReportedTotals({ foo: 1 })).toEqual({ netWorth: null, liabilities: null, totalCurrentValue: null, totalInvested: null });
  });

  it('lists the asset types the user holds', () => {
    expect(heldAssetTypes(snapshot)).toEqual(['MF', 'IND_STOCK']);
    expect(heldAssetTypes(null)).toEqual([]);
  });
});

describe('snapshotTotalsAsInputs', () => {
  it('adds a labelled total row only for asset types without position data', () => {
    const snap = { investments: [
      { asset_type: 'STOCK', invested_value: 10, current_value: 20 },
      { asset_type: 'GOLD', invested_value: 5, current_value: 8 },
      { asset_type: 'MF', invested_value: 1, current_value: 2 },
    ] };
    const inputs = snapshotTotalsAsInputs(snap, new Set(['STOCK', 'IND_STOCK', 'MF']));
    const { holdings } = normalizeHoldings(inputs);
    expect(holdings).toHaveLength(1);
    expect(holdings[0]).toMatchObject({
      assetName: 'Gold (total, no position detail)', assetType: 'Gold', quantity: null,
      investedAmount: 5, currentValue: 8, profitLoss: 3,
    });
  });
});

describe('extractLiabilities', () => {
  it('reads loans and credit cards as reported', () => {
    const r = extractLiabilities({ liabilities: {
      total: 1200, total_loan_balance: 1000, total_credit_card_due: 200,
      loans: [{ lender: 'Bank A', loan_type: null, current_balance: 1000 }],
      credit_cards: [{ name: 'Card B', card_variant: 'Gold', total_due: '200', due_date: '2026-11-05' }],
    } })!;
    expect(r).toMatchObject({ total: 1200, loansTotal: 1000, creditCardsTotal: 200, itemsTotal: 1200 });
    expect(r.items).toEqual([
      expect.objectContaining({ kind: 'loan', name: 'Bank A', detail: null, amount: 1000, dueDate: null }),
      expect.objectContaining({ kind: 'credit_card', name: 'Card B', detail: 'Gold', amount: 200, dueDate: '2026-11-05' }),
    ]);
  });
  it('returns null without a liabilities section and keeps unknown amounts null', () => {
    expect(extractLiabilities({ total_networth: 1 })).toBeNull();
    const r = extractLiabilities({ liabilities: { loans: [{ lender: 'X', current_balance: 'unknown' }] } })!;
    expect(r.total).toBeNull();
    expect(r.items[0].amount).toBeNull();
    expect(r.itemsTotal).toBeNull();
  });
});
