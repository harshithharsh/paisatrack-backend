import type { DataSource } from '../domain/types.js';
import type { Goal, GoalBaseline, GoalInput } from '../domain/goals.js';
import type { ManualInvestment, ManualInvestmentInput } from '../domain/manual.js';
import type { ManualLiability, ManualLiabilityInput } from '../domain/manualLiabilities.js';
import type { PerformancePoint, Repository, Snapshot, SyncRun } from './types.js';

/** In-memory Repository used by the unit tests. */
export class MemoryRepository implements Repository {
  secrets = new Map<string, string>();
  runs: SyncRun[] = [];
  snapshots: Snapshot[] = [];
  raw: { syncRunId: number; toolName: string; args: unknown; payload: unknown }[] = [];
  goals: Goal[] = [];
  manual: ManualInvestment[] = [];
  liabilities: ManualLiability[] = [];
  private nextLiabilityId = 1;
  private nextManualId = 1;
  private nextGoalId = 1;

  async ping() {
    return true;
  }
  async getSecret(key: string) {
    return this.secrets.get(key) ?? null;
  }
  async setSecret(key: string, value: string) {
    this.secrets.set(key, value);
  }
  async deleteSecrets(keys: string[]) {
    keys.forEach((k) => this.secrets.delete(k));
  }
  async startSyncRun(dataSource: DataSource) {
    const id = this.runs.length + 1;
    this.runs.push({ id, startedAt: new Date().toISOString(), finishedAt: null, status: 'running', dataSource,
      error: null, warnings: [], tools: [], report: null });
    return id;
  }
  async finishSyncRun(id: number, r: Parameters<Repository['finishSyncRun']>[1]) {
    const run = this.runs.find((x) => x.id === id)!;
    Object.assign(run, { ...r, error: r.error ?? null, report: r.report ?? null, finishedAt: new Date().toISOString() });
  }
  async saveRawPayload(syncRunId: number, toolName: string, args: unknown, payload: unknown) {
    this.raw.push({ syncRunId, toolName, args, payload });
  }
  async saveSnapshot(s: Snapshot) {
    this.snapshots.push(s);
  }
  async latestSyncRun(dataSource: DataSource) {
    return this.runs.filter((r) => r.dataSource === dataSource).at(-1) ?? null;
  }
  async lastSuccessfulSync(dataSource: DataSource) {
    return [...this.runs].reverse().find((r) => r.dataSource === dataSource && (r.status === 'success' || r.status === 'partial')) ?? null;
  }
  async latestSnapshot(dataSource: DataSource) {
    return this.snapshots.filter((s) => s.dataSource === dataSource).at(-1) ?? null;
  }
  async performanceHistory(dataSource: DataSource): Promise<PerformancePoint[]> {
    return this.snapshots
      .filter((s) => s.dataSource === dataSource)
      .map((s) => ({
        capturedAt: s.capturedAt,
        totalCurrentValue: s.summary.totalCurrentValue,
        totalInvested: s.summary.totalInvested,
        totalProfitLoss: s.summary.totalProfitLoss,
      }));
  }
  async listGoals() {
    return [...this.goals].sort((a, b) => a.targetDate.localeCompare(b.targetDate) || a.id - b.id);
  }
  async createGoal(g: GoalInput, b: GoalBaseline) {
    const now = new Date().toISOString();
    const goal = { ...g, ...b, id: this.nextGoalId++, closedAt: null, closedAmount: null, enabled: true, createdAt: now, updatedAt: now };
    this.goals.push(goal);
    return goal;
  }
  async updateGoal(id: number, g: GoalInput, b?: GoalBaseline) {
    const goal = this.goals.find((x) => x.id === id);
    if (!goal) return null;
    Object.assign(goal, g, b ?? {}, { updatedAt: new Date().toISOString() });
    return goal;
  }
  async deleteGoal(id: number) {
    const before = this.goals.length;
    this.goals = this.goals.filter((x) => x.id !== id);
    return this.goals.length < before;
  }
  async setGoalClosed(id: number, closed: { closedAmount: number } | null) {
    const goal = this.goals.find((x) => x.id === id);
    if (!goal) return null;
    Object.assign(goal, {
      closedAt: closed ? new Date().toISOString() : null,
      closedAmount: closed?.closedAmount ?? null,
      updatedAt: new Date().toISOString(),
    });
    return goal;
  }
  async setGoalEnabled(id: number, enabled: boolean) {
    const goal = this.goals.find((x) => x.id === id);
    if (!goal) return null;
    Object.assign(goal, { enabled, updatedAt: new Date().toISOString() });
    return goal;
  }
  async listManualInvestments() {
    return [...this.manual].sort((a, b) => b.currentValue - a.currentValue || a.id - b.id);
  }
  async createManualInvestment(input: ManualInvestmentInput) {
    const now = new Date().toISOString();
    const m = { ...input, id: this.nextManualId++, createdAt: now, updatedAt: now };
    this.manual.push(m);
    return m;
  }
  async updateManualInvestment(id: number, input: ManualInvestmentInput) {
    const m = this.manual.find((x) => x.id === id);
    if (!m) return null;
    Object.assign(m, input, { updatedAt: new Date().toISOString() });
    return m;
  }
  async deleteManualInvestment(id: number) {
    const before = this.manual.length;
    this.manual = this.manual.filter((x) => x.id !== id);
    return this.manual.length < before;
  }
  async listManualLiabilities() {
    return [...this.liabilities].sort((a, b) => b.amount - a.amount || a.id - b.id);
  }
  async createManualLiability(input: ManualLiabilityInput) {
    const now = new Date().toISOString();
    const m = { ...input, id: this.nextLiabilityId++, createdAt: now, updatedAt: now };
    this.liabilities.push(m);
    return m;
  }
  async updateManualLiability(id: number, input: ManualLiabilityInput) {
    const m = this.liabilities.find((x) => x.id === id);
    if (!m) return null;
    Object.assign(m, input, { updatedAt: new Date().toISOString() });
    return m;
  }
  async deleteManualLiability(id: number) {
    const before = this.liabilities.length;
    this.liabilities = this.liabilities.filter((x) => x.id !== id);
    return this.liabilities.length < before;
  }
}
