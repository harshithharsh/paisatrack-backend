export type DataSource = 'indmoney' | 'mock';

/** One position after normalisation. null always means "not provided by the source". */
export interface Holding {
  id: string;
  assetName: string;
  assetType: string;
  symbol: string | null;
  broker: string | null;
  currency: string;
  currencyAssumed: boolean;
  quantity: number | null;
  investedAmount: number | null;
  currentValue: number | null;
  /** Current − Invested, only when both are known. */
  profitLoss: number | null;
  /** Profit/Loss ÷ Invested × 100, only when Invested > 0. */
  returnPct: number | null;
  /** Change in current value since the previous trading day, as INDmoney reports it. null when not provided. */
  dayChange?: number | null;
  /** 'manual' for investments the user added by hand; absent means it came from INDmoney. */
  source?: 'indmoney' | 'manual' | 'upstox';
}

/** Totals over a subset of holdings (e.g. financial assets: everything except real estate and vehicles). */
export interface FinancialTotals {
  totalCurrentValue: number | null;
  totalInvested: number | null;
  totalProfitLoss: number | null;
  /** Absolute return since purchase (not annualised): P&L ÷ invested × 100. */
  returnPct: number | null;
  withCurrentValue: number;
  withCostBasis: number;
}

export interface PortfolioSummary {
  currency: 'INR';
  holdingsCount: number;
  /** Sum of current value of INR holdings that report a current value. */
  totalCurrentValue: number | null;
  /** Sum of invested amount for holdings that report BOTH invested and current value. */
  totalInvested: number | null;
  /** Current value of the same covered set minus totalInvested. */
  totalProfitLoss: number | null;
  returnPct: number | null;
  coverage: {
    withCurrentValue: number;
    withCostBasis: number;
    excludedOtherCurrency: number;
  };
  /** Only when INDmoney itself reports it; never computed from investments alone. */
  netWorth: { value: number; source: 'reported_by_indmoney' } | null;
  /** Same figures for financial assets only (real estate and vehicles excluded). */
  financial?: FinancialTotals | null;
  /** Sum of reported one-day changes, over the holdings that report one (see dayChangeCoverage). */
  dayChange?: number | null;
  /** dayChange ÷ (yesterday's value of those holdings) × 100. */
  dayChangePct?: number | null;
  dayChangeCoverage?: number;
  /** Hand-entered debts; added to the liabilities figure, not to INDmoney's reported net worth. */
  manualLiabilities?: { count: number; total: number };
  /** Hand-entered investments included in the totals above (not in INDmoney's net worth). */
  manual?: { count: number; currentValue: number };
  liabilities: { value: number; source: 'reported_by_indmoney' } | null;
}

export interface Liability {
  id: string;
  kind: 'loan' | 'credit_card' | 'other';
  name: string;
  /** Loan type or card variant, when INDmoney provides it. */
  detail: string | null;
  amount: number | null;
  /** Credit cards only (YYYY-MM-DD). */
  dueDate: string | null;
  /** 'manual' for debts the user added; absent means INDmoney reported it. */
  source?: 'manual';
  manualId?: number;
}

/** Liabilities exactly as INDmoney reports them in networth_snapshot; never estimated. */
export interface LiabilitiesReport {
  currency: 'INR';
  total: number | null;
  loansTotal: number | null;
  creditCardsTotal: number | null;
  /** Sum of the listed items, to show whether the item list accounts for the reported total. */
  itemsTotal: number | null;
  items: Liability[];
}

export interface AllocationSlice {
  assetType: string;
  currentValue: number;
  percentage: number;
  holdingsCount: number;
}

/** Outcome of the optional Upstox fetch during a sync. */
export interface UpstoxSyncResult {
  status: 'ok' | 'error' | 'not_configured';
  holdings: number;
  /** INDmoney rows for Upstox that the Upstox data replaced. */
  replaced: number;
  error: string | null;
}

export interface NormalizationReport {
  holdingsFound: number;
  duplicatesRemoved: number;
  mergedLots: number;
  unmappedFields: string[];
  warnings: string[];
  upstox?: UpstoxSyncResult;
}
