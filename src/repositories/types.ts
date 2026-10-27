import type { Goal, GoalBaseline, GoalInput } from '../domain/goals.js';
import type { ManualInvestment, ManualInvestmentInput } from '../domain/manual.js';
import type { ManualLiability, ManualLiabilityInput } from '../domain/manualLiabilities.js';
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
}

export interface Repository {
  ping(): Promise<boolean>;
  getSecret(key: string): Promise<string | null>;
  setSecret(key: string, value: string): Promise<void>;
  deleteSecrets(keys: string[]): Promise<void>;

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

  listManualInvestments(): Promise<ManualInvestment[]>;
  createManualInvestment(input: ManualInvestmentInput): Promise<ManualInvestment>;
  updateManualInvestment(id: number, input: ManualInvestmentInput): Promise<ManualInvestment | null>;
  deleteManualInvestment(id: number): Promise<boolean>;

  listManualLiabilities(): Promise<ManualLiability[]>;
  createManualLiability(input: ManualLiabilityInput): Promise<ManualLiability>;
  updateManualLiability(id: number, input: ManualLiabilityInput): Promise<ManualLiability | null>;
  deleteManualLiability(id: number): Promise<boolean>;
}
