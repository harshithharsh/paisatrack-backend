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
  /** 'manual' for investments the user added by hand, 'budget' for a Budget bank account; absent means INDmoney. */
  source?: 'indmoney' | 'manual' | 'upstox' | 'budget';
  /** Budget bank accounts shown as a holding: the account's id, to edit it on the Budget page. */
  budgetAccountId?: number;
  /** Hand-added holdings linked to a market price: which kind, the last price and when it is from. */
  priceKind?: 'stock' | 'mf';
  lastPrice?: number | null;
  priceAt?: string | null;
  /** Hand-added fixed deposits: the terms, and the term, time left and amounts worked out from them. */
  deposit?: import('./deposit.js').DepositInfo;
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
  /**
   * PaisaTrack's net worth: every valued holding (INDmoney, Upstox, manual) minus every liability (INDmoney's and
   * your own). computeSummary alone fills INDmoney's figure; portfolioView replaces it with this calculation.
   */
  netWorth: { value: number; source: 'reported_by_indmoney' | 'paisatrack'; assets?: number; liabilities?: number } | null;
  /** Same figures for financial assets only (real estate and vehicles excluded). */
  financial?: FinancialTotals | null;
  /** Sum of reported one-day changes, over the holdings that report one (see dayChangeCoverage). */
  dayChange?: number | null;
  /** dayChange ÷ (yesterday's value of those holdings) × 100. */
  dayChangePct?: number | null;
  dayChangeCoverage?: number;
  /** Hand-entered debts; added to the liabilities figure, not to INDmoney's reported net worth. */
  manualLiabilities?: { count: number; total: number };
  /**
   * Cash and wallet balances from the Budget page, added to net worth's assets. Budget bank accounts are holdings
   * (Savings Accounts) instead, so they count once.
   */
  accounts?: { count: number; total: number };
  /** What the Budget page's credit cards owe; added to the liabilities figure. */
  budgetCards?: { count: number; total: number };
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
  /** 'manual' for debts the user added, 'budget' for a Budget credit card; absent means INDmoney reported it. */
  source?: 'manual' | 'budget';
  manualId?: number;
  /** Budget credit cards: the account's id, to edit it on the Budget page. */
  budgetAccountId?: number;
  /** Your own loan marked Closed: amount is 0 (it counts ₹0) and this is the amount you had typed. */
  typedAmount?: number;
  /** Your own label for a loan (set on the Liabilities page); 'active' until you change it. */
  status?: LoanStatus;
}

export const LOAN_STATUSES = ['active', 'closing_soon', 'closed', 'overdue'] as const;
export type LoanStatus = (typeof LOAN_STATUSES)[number];
/** Stable key for a liability's status: survives syncs (INDmoney rows) and edits (your own, by id). */
export const statusKey = (l: Pick<Liability, 'kind' | 'name' | 'source' | 'manualId'>) =>
  l.source === 'manual' ? `manual:${l.manualId}` : `indmoney:${l.kind}:${l.name.trim().toLowerCase()}`;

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

/** How the stored Upstox copy was used during a sync. */
export interface UpstoxSyncResult {
  /** ok: a stored copy was applied; not_synced: no copy stored yet. ('error' / 'not_configured' are from older syncs.) */
  status: 'ok' | 'not_synced' | 'error' | 'not_configured';
  /** Holdings in the stored copy. */
  holdings: number;
  /** INDmoney Upstox rows that got their cost from the stored copy. */
  replaced: number;
  /** Stored holdings INDmoney doesn't report, added from the copy (values as of the copy). */
  added?: number;
  snapshotAt?: string | null;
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
