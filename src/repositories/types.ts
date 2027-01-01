import type { Goal, GoalBaseline, GoalInput } from '../domain/goals.js';
import type { ManualInvestment, ManualInvestmentInput, ManualPrice } from '../domain/manual.js';
import type { ManualLiability, ManualLiabilityInput } from '../domain/manualLiabilities.js';
import type { RewardEntryInput, RewardProgram, RewardProgramInput } from '../domain/rewards.js';
import type {
  BudgetAccountInput, BudgetCategory, BudgetItem, BudgetKind, StoredBudgetAccount, BudgetItemInput, BudgetItemSchedule, BudgetTransfer, BudgetTransferInput, BudgetTransaction, BudgetTransactionInput, SavingsPoint,
} from '../domain/budget.js';
import type { AllocationSlice, DataSource, Holding, LiabilitiesReport, NormalizationReport, PortfolioSummary } from '../domain/types.js';

export interface ToolInfo {
  name: string;
  description: string | null;
  inputSchema: unknown;
  /** Whether this dashboard calls the tool during a sync. */
  usedForSync: boolean;
}

export type SyncStatus = 'running' | 'success' | 'partial' | 'failed';

export interface SyncRun {
  id: number;
  startedAt: string;
  finishedAt: string | null;
  status: SyncStatus;
  dataSource: DataSource;
  error: string | null;
  warnings: string[];
  tools: ToolInfo[];
  report: NormalizationReport | null;
}

export interface Snapshot {
  syncRunId: number;
  capturedAt: string;
  dataSource: DataSource;
  summary: PortfolioSummary;
  allocation: AllocationSlice[];
  holdings: Holding[];
  /** null when the snapshot had no liabilities section (or the sync predates this field). */
  liabilities: LiabilitiesReport | null;
}

export interface PerformancePoint {
  capturedAt: string;
  totalCurrentValue: number | null;
  totalInvested: number | null;
  totalProfitLoss: number | null;
  /** Everything except real estate and vehicles. */
  financialCurrentValue: number | null;
  /** null for syncs made before the app recorded financial totals. */
  financialInvested: number | null;
}

/** The first account is the owner: the only one that can connect INDmoney and Upstox. */
export const OWNER_ID = 1;

/** A person with a login. The password itself is never stored: only a salted scrypt hash. */
export interface User {
  id: number;
  name: string;
  /** Lower-case. null only for the owner's login made before accounts had emails, until one is set. */
  email: string | null;
  passwordHash: string;
  passwordSalt: string;
  createdAt: string;
  /** Google account id when the person has signed in with Google; null otherwise. */
  googleSub: string | null;
}

/** Key-value secrets: app-wide on Repository (the app's INDmoney registration), per person on UserRepository (their INDmoney sign-in). */
export interface SecretStore {
  getSecret(key: string): Promise<string | null>;
  setSecret(key: string, value: string): Promise<void>;
  deleteSecrets(keys: string[]): Promise<void>;
}

/**
 * The app-wide repository: accounts, sessions and app secrets. It has no access to anyone's financial data;
 * that goes through forUser(), which returns a repository bound to one user.
 */
export interface Repository extends SecretStore {
  ping(): Promise<boolean>;
  /** Everything one user owns. Every read and write is limited to that user. */
  forUser(userId: number): UserRepository;

  countUsers(): Promise<number>;
  getUser(id: number): Promise<User | null>;
  findUserByEmail(email: string): Promise<User | null>;
  /** Throws on a duplicate email. */
  createUser(input: { name: string; email: string | null; passwordHash: string; passwordSalt: string }): Promise<User>;
  /** Throws on a duplicate email. */
  setUserEmail(id: number, email: string): Promise<User | null>;
  setUserName(id: number, name: string): Promise<User | null>;
  findUserByGoogleSub(sub: string): Promise<User | null>;
  /** Links a Google account. Throws if that Google account is already linked to someone else. */
  setUserGoogleSub(id: number, sub: string): Promise<User | null>;

  /** Stores a hash of the session token (never the token) and keeps only the user's newest `keep` sessions. */
  createSession(userId: number, tokenHash: string, expiresAt: number, keep: number, now?: number): Promise<void>;
  /**
   * The user a live session belongs to: not expired, and used within the last `idleMs`. Marks it as used now
   * (at most once a minute). A session idle for longer is deleted.
   */
  findSession(tokenHash: string, now: number, idleMs: number): Promise<{ userId: number } | null>;
  deleteSession(tokenHash: string): Promise<void>;
  /** Deletes an account and everything it owns (budget, goals, investments, settings, sessions). Never the owner's. */
  deleteUser(id: number): Promise<boolean>;
  /** Ids of users with at least one investment linked to a market price (for the price refresher; ids only). */
  usersWithPricedInvestments(): Promise<number[]>;
  /** Ids of users who are signed in to INDmoney (for the automatic refresh; ids only). */
  usersWithIndmoneySignIn(): Promise<number[]>;
  /** Stores one failed request in application_error_log (and drops entries older than 90 days). */
  recordApplicationError(entry: ApplicationError): Promise<void>;
}

/** One request that failed with a 500. Already stripped of secrets by the caller. */
export interface ApplicationError {
  method: string;
  /** Without the query string. */
  path: string;
  status: number;
  errorCode: string | null;
  errorName: string | null;
  message: string;
  stack: string | null;
  userId: number | null;
}

/**
 * One user's data. Ids belonging to other users behave as if they did not exist. Its secrets (getSecret and the rest)
 * are this user's own INDmoney sign-in, stored encrypted; nothing else can read them.
 */
export interface UserRepository extends SecretStore {
  readonly userId: number;
  /** This user's own settings (assistant provider, keys, notes, hidden holdings, loan statuses, the brief). */
  getSetting(key: string): Promise<string | null>;
  setSetting(key: string, value: string): Promise<void>;
  deleteSettings(keys: string[]): Promise<void>;

  /** Upstox holdings stored by a one-time sync; the latest copy is what syncs use. */
  saveUpstoxSnapshot(rows: unknown[]): Promise<{ fetchedAt: string }>;
  latestUpstoxSnapshot(): Promise<{ fetchedAt: string; rows: unknown[] } | null>;
  startSyncRun(dataSource: DataSource): Promise<number>;
  finishSyncRun(
    id: number,
    result: { status: SyncStatus; error?: string | null; warnings: string[]; tools: ToolInfo[]; report?: NormalizationReport | null },
  ): Promise<void>;
  saveRawPayload(syncRunId: number, toolName: string, args: unknown, payload: unknown): Promise<void>;
  saveSnapshot(snapshot: Snapshot): Promise<void>;

  latestSyncRun(dataSource: DataSource): Promise<SyncRun | null>;
  lastSuccessfulSync(dataSource: DataSource): Promise<SyncRun | null>;
  latestSnapshot(dataSource: DataSource): Promise<Snapshot | null>;
  performanceHistory(dataSource: DataSource, limit?: number): Promise<PerformancePoint[]>;

  listGoals(): Promise<Goal[]>;
  createGoal(input: GoalInput, baseline: GoalBaseline): Promise<Goal>;
  /** Returns null when the goal does not exist. A baseline resets where "on track" is measured from. */
  updateGoal(id: number, input: GoalInput, baseline?: GoalBaseline): Promise<Goal | null>;
  deleteGoal(id: number): Promise<boolean>;
  /** closedAmount null reopens the goal. */
  setGoalClosed(id: number, closed: { closedAmount: number } | null): Promise<Goal | null>;
  setGoalEnabled(id: number, enabled: boolean): Promise<Goal | null>;
  /** Saves the order goals are listed in: `ids` first, in that order; goals left out follow by target date. */
  reorderGoals(ids: number[]): Promise<void>;

  listManualInvestments(): Promise<ManualInvestment[]>;
  createManualInvestment(input: ManualInvestmentInput): Promise<ManualInvestment>;
  updateManualInvestment(id: number, input: ManualInvestmentInput): Promise<ManualInvestment | null>;
  deleteManualInvestment(id: number): Promise<boolean>;
  /** Saves a fetched market price and the value it gives. false when the investment is gone. */
  setManualPrice(id: number, price: ManualPrice & { currentValue: number }): Promise<boolean>;

  listManualLiabilities(): Promise<ManualLiability[]>;
  createManualLiability(input: ManualLiabilityInput): Promise<ManualLiability>;
  updateManualLiability(id: number, input: ManualLiabilityInput): Promise<ManualLiability | null>;
  deleteManualLiability(id: number): Promise<boolean>;

  getBudgetPlan(): Promise<{ categories: BudgetCategory[]; items: BudgetItem[] }>;
  /** Adds a category at the end. Throws on a duplicate name. */
  createBudgetCategory(input: { name: string; kind: BudgetKind }): Promise<BudgetCategory>;
  /** Throws on a duplicate name. */
  updateBudgetCategory(id: number, input: { name: string; kind: BudgetKind }): Promise<BudgetCategory | null>;
  /** Removes the category with its lines and transactions. */
  deleteBudgetCategory(id: number): Promise<boolean>;
  /** `fromMonth`: the first month the line is in the plan (null = every month). */
  createBudgetItem(categoryId: number, input: BudgetItemInput, fromMonth?: string | null): Promise<BudgetItem | null>;
  /** Renames and re-notes the line. With `schedule`, also replaces when it is in the plan and its amounts. */
  updateBudgetItem(id: number, input: Pick<BudgetItemInput, 'name' | 'note'> & Partial<BudgetItemInput>, schedule?: BudgetItemSchedule): Promise<BudgetItem | null>;
  deleteBudgetItem(id: number): Promise<boolean>;
  listRewardPrograms(): Promise<RewardProgram[]>;
  /** Also records the starting balance as the first history entry. Throws on a duplicate name. */
  createRewardProgram(input: RewardProgramInput, startDate: string): Promise<RewardProgram>;
  /** Name, value and expiry; a change in points is recorded as an adjustment. Throws on a duplicate name. */
  updateRewardProgram(id: number, input: RewardProgramInput, today: string): Promise<RewardProgram | null>;
  deleteRewardProgram(id: number): Promise<boolean>;
  /** Earn (+) or use (−) points; the ₹ value moves at the current value per point. null if the program is gone. */
  addRewardEntry(programId: number, entry: RewardEntryInput): Promise<RewardProgram | 'insufficient' | null>;
  listBudgetAccounts(): Promise<StoredBudgetAccount[]>;
  /** Throws on a duplicate kind + name. */
  createBudgetAccount(input: BudgetAccountInput & { referenceKey?: string | null }): Promise<StoredBudgetAccount>;
  /** Renaming also renames the account on its transactions. Throws on a duplicate kind + name. */
  updateBudgetAccount(id: number, input: BudgetAccountInput): Promise<StoredBudgetAccount | null>;
  /** Transactions keep the account's name. */
  deleteBudgetAccount(id: number): Promise<boolean>;
  /** One plan line's transactions added up per month, oldest first (only months that have any). */
  budgetLineHistory(itemId: number): Promise<{ month: string; amount: number; count: number }[]>;
  /** Transactions dated in that month (YYYY-MM), newest first. */
  listBudgetTransactions(month: string): Promise<BudgetTransaction[]>;
  /** Transactions recorded (created) after this time, any date. */
  listBudgetTransactionsCreatedAfter(at: string): Promise<BudgetTransaction[]>;
  getBudgetTransaction(id: number): Promise<BudgetTransaction | null>;
  createBudgetTransaction(input: BudgetTransactionInput): Promise<BudgetTransaction>;
  updateBudgetTransaction(id: number, input: BudgetTransactionInput): Promise<BudgetTransaction | null>;
  deleteBudgetTransaction(id: number): Promise<boolean>;
  /** Transfers dated in the month (YYYY-MM), newest first. */
  listBudgetTransfers(month: string): Promise<BudgetTransfer[]>;
  /** Transfers recorded after `at` (any date): they move balances typed before them. */
  listBudgetTransfersCreatedAfter(at: string): Promise<BudgetTransfer[]>;
  createBudgetTransfer(input: BudgetTransferInput): Promise<BudgetTransfer>;
  updateBudgetTransfer(id: number, input: BudgetTransferInput): Promise<BudgetTransfer | null>;
  deleteBudgetTransfer(id: number): Promise<boolean>;
  /** Savings-account balances at every sync, from stored holdings. */
  savingsHistory(dataSource: DataSource, assetType: string): Promise<SavingsPoint[]>;
}
