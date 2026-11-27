import type { DataSource } from '../domain/types.js';
import type { Goal, GoalBaseline, GoalInput } from '../domain/goals.js';
import type { ManualInvestment, ManualInvestmentInput, ManualPrice } from '../domain/manual.js';
import type { ManualLiability, ManualLiabilityInput } from '../domain/manualLiabilities.js';
import type { BudgetAccountInput, StoredBudgetAccount, BudgetItemSchedule, BudgetTransfer, BudgetTransferInput } from '../domain/budget.js';
import { applyEntry, type RewardEntryInput, type RewardProgram, type RewardProgramInput } from '../domain/rewards.js';
import type { BudgetCategory, BudgetItem, BudgetItemInput, BudgetKind, BudgetPlanInput, BudgetTransaction, BudgetTransactionInput, SavingsPoint } from '../domain/budget.js';
import type { PerformancePoint, Repository, Snapshot, SyncRun, User, UserRepository } from './types.js';
import { OWNER_ID } from './types.js';

/** Id counters shared by every user's store, so ids are unique across users as they are in PostgreSQL. */
class Ids {
  private next: Record<string, number> = {};
  take(kind: string) {
    this.next[kind] = (this.next[kind] ?? 0) + 1;
    return this.next[kind];
  }
}

/** In-memory Repository used by the unit tests: accounts, sessions and app secrets, plus one store per user. */
export class MemoryRepository implements Repository {
  secrets = new Map<string, string>();
  users: User[] = [];
  sessions: { userId: number; tokenHash: string; expiresAt: number }[] = [];
  private readonly ids = new Ids();
  private readonly stores = new Map<number, MemoryUserRepository>();

  async ping() {
    return true;
  }
  async usersWithPricedInvestments() {
    return [...this.stores.entries()].filter(([, s]) => s.manual.some((m) => m.priceKind)).map(([id]) => id).sort((a, b) => a - b);
  }
  forUser(userId: number) {
    let store = this.stores.get(userId);
    if (!store) this.stores.set(userId, (store = new MemoryUserRepository(userId, this.ids)));
    return store;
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
  async countUsers() {
    return this.users.length;
  }
  async getUser(id: number) {
    return this.users.find((u) => u.id === id) ?? null;
  }
  async findUserByEmail(email: string) {
    return this.users.find((u) => u.email === email.toLowerCase()) ?? null;
  }
  async createUser(input: { name: string; email: string | null; passwordHash: string; passwordSalt: string }) {
    const email = input.email?.toLowerCase() ?? null;
    if (email && this.users.some((u) => u.email === email)) throw new Error('duplicate key value violates unique constraint');
    const user: User = { ...input, email, id: this.ids.take('user'), createdAt: new Date().toISOString(), googleSub: null };
    this.users.push(user);
    return user;
  }
  async setUserEmail(id: number, email: string) {
    const user = this.users.find((u) => u.id === id);
    if (!user) return null;
    if (this.users.some((u) => u.id !== id && u.email === email.toLowerCase())) throw new Error('duplicate key value violates unique constraint');
    user.email = email.toLowerCase();
    return user;
  }
  async findUserByGoogleSub(sub: string) {
    return this.users.find((u) => u.googleSub === sub) ?? null;
  }
  async setUserGoogleSub(id: number, sub: string) {
    const user = this.users.find((u) => u.id === id);
    if (!user) return null;
    if (this.users.some((u) => u.id !== id && u.googleSub === sub)) throw new Error('duplicate key value violates unique constraint');
    user.googleSub = sub;
    return user;
  }
  async createSession(userId: number, tokenHash: string, expiresAt: number, keep: number) {
    this.sessions.push({ userId, tokenHash, expiresAt });
    const mine = this.sessions.filter((s) => s.userId === userId);
    const drop = new Set(mine.slice(0, Math.max(0, mine.length - keep)));
    this.sessions = this.sessions.filter((s) => !drop.has(s));
  }
  async findSession(tokenHash: string, now: number) {
    const s = this.sessions.find((x) => x.tokenHash === tokenHash && x.expiresAt > now);
    return s ? { userId: s.userId } : null;
  }
  async deleteSession(tokenHash: string) {
    this.sessions = this.sessions.filter((s) => s.tokenHash !== tokenHash);
  }

  async deleteUser(id: number) {
    if (id === OWNER_ID) throw new Error('The owner account cannot be deleted');
    const before = this.users.length;
    this.users = this.users.filter((u) => u.id !== id);
    this.sessions = this.sessions.filter((s) => s.userId !== id);
    this.stores.delete(id);
    return this.users.length < before;
  }
}

/** One user's data, held apart from everyone else's. */
export class MemoryUserRepository implements UserRepository {
  settings = new Map<string, string>();
  runs: SyncRun[] = [];
  snapshots: Snapshot[] = [];
  raw: { syncRunId: number; toolName: string; args: unknown; payload: unknown }[] = [];
  goals: Goal[] = [];
  manual: ManualInvestment[] = [];
  liabilities: ManualLiability[] = [];
  budgetCategories: BudgetCategory[] = [];
  budgetItems: BudgetItem[] = [];
  budgetTransactions: BudgetTransaction[] = [];
  budgetTransfers: BudgetTransfer[] = [];
  budgetAccounts: StoredBudgetAccount[] = [];
  rewards: RewardProgram[] = [];
  private upstoxSnapshots: { fetchedAt: string; rows: unknown[] }[] = [];

  constructor(readonly userId: number, private readonly ids: Ids) {}

  async getSetting(key: string) {
    return this.settings.get(key) ?? null;
  }
  async setSetting(key: string, value: string) {
    this.settings.set(key, value);
  }
  async deleteSettings(keys: string[]) {
    keys.forEach((k) => this.settings.delete(k));
  }
  async saveUpstoxSnapshot(rows: unknown[]) {
    const s = { fetchedAt: new Date().toISOString(), rows: structuredClone(rows) };
    this.upstoxSnapshots.push(s);
    return { fetchedAt: s.fetchedAt };
  }
  async latestUpstoxSnapshot() {
    return this.upstoxSnapshots.at(-1) ?? null;
  }
  async startSyncRun(dataSource: DataSource) {
    const id = this.ids.take('syncRun');
    this.runs.push({ id, startedAt: new Date().toISOString(), finishedAt: null, status: 'running', dataSource,
      error: null, warnings: [], tools: [], report: null });
    return id;
  }
  async finishSyncRun(id: number, r: Parameters<UserRepository['finishSyncRun']>[1]) {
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
        financialCurrentValue: s.summary.financial?.totalCurrentValue ?? null,
        financialInvested: s.summary.financial?.totalInvested ?? null,
      }));
  }
  async listGoals() {
    return [...this.goals].sort((a, b) => a.targetDate.localeCompare(b.targetDate) || a.id - b.id);
  }
  async createGoal(g: GoalInput, b: GoalBaseline) {
    const now = new Date().toISOString();
    const goal = { ...g, ...b, id: this.ids.take('goal'), closedAt: null, closedAmount: null, enabled: true, createdAt: now, updatedAt: now };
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
    const priceKind = input.priceKind ?? null;
    const m: ManualInvestment = {
      ...input, priceKind, priceRef: priceKind ? (input.priceRef ?? null) : null,
      lastPrice: null, prevClose: null, priceAt: null, id: this.ids.take('manual'), createdAt: now, updatedAt: now,
    };
    this.manual.push(m);
    return m;
  }
  async updateManualInvestment(id: number, input: ManualInvestmentInput) {
    const m = this.manual.find((x) => x.id === id);
    if (!m) return null;
    const { priceKind, priceRef, ...rest } = input;
    Object.assign(m, rest, { updatedAt: new Date().toISOString() });
    if (priceKind !== undefined) {
      const ref = priceKind ? (priceRef ?? null) : null;
      if (priceKind !== m.priceKind || ref !== m.priceRef) Object.assign(m, { lastPrice: null, prevClose: null, priceAt: null });
      Object.assign(m, { priceKind, priceRef: ref });
    }
    return m;
  }
  async setManualPrice(id: number, p: ManualPrice & { currentValue: number }) {
    const m = this.manual.find((x) => x.id === id);
    if (!m?.priceKind) return false;
    Object.assign(m, p);
    return true;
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
    const m = { ...input, id: this.ids.take('liability'), createdAt: now, updatedAt: now };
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
  async getBudgetPlan() {
    return { categories: this.budgetCategories.map((c) => ({ ...c })), items: this.budgetItems.map((i) => ({ ...i, changes: [...i.changes] })) };
  }
  async replaceBudgetPlan(plan: BudgetPlanInput) {
    const keepItems = new Set<number>();
    const keepCats = new Set<number>();
    let kept = 0;
    let items = 0;
    plan.categories.forEach((cat, ci) => {
      let c = this.budgetCategories.find((x) => x.name === cat.name);
      if (!c) this.budgetCategories.push((c = { id: this.ids.take('category'), name: cat.name, kind: cat.kind, position: ci }));
      Object.assign(c, { kind: cat.kind, position: ci });
      keepCats.add(c.id);
      cat.items.forEach((it, ii) => {
        let item = this.budgetItems.find((x) => x.categoryId === c!.id && x.name === it.name);
        if (item) kept++;
        else this.budgetItems.push((item = { id: this.ids.take('item'), categoryId: c!.id, name: it.name, planned: 0, note: null, position: ii, fromMonth: null, untilMonth: null, changes: [] }));
        Object.assign(item, { planned: it.planned, note: it.note, position: ii });
        keepItems.add(item.id);
        items++;
      });
    });
    // Only categories in the file lose lines that are no longer in it; categories added in the app stay as they are.
    const gone = (x: BudgetItem) => keepCats.has(x.categoryId) && !keepItems.has(x.id);
    const goneIds = new Set(this.budgetItems.filter(gone).map((x) => x.id));
    this.budgetItems = this.budgetItems.filter((x) => !gone(x));
    this.budgetTransactions = this.budgetTransactions.map((t) => (t.itemId !== null && goneIds.has(t.itemId) ? { ...t, itemId: null } : t));
    const removed = goneIds.size;
    return { categories: plan.categories.length, items, kept, removed };
  }
  async createBudgetCategory(input: { name: string; kind: BudgetKind }) {
    if (this.budgetCategories.some((c) => c.name === input.name)) throw new Error('duplicate key value violates unique constraint');
    const c = { ...input, id: this.ids.take('category'), position: Math.max(-1, ...this.budgetCategories.map((x) => x.position)) + 1 };
    this.budgetCategories.push(c);
    return c;
  }
  async updateBudgetCategory(id: number, input: { name: string; kind: BudgetKind }) {
    const c = this.budgetCategories.find((x) => x.id === id);
    if (!c) return null;
    if (this.budgetCategories.some((x) => x.id !== id && x.name === input.name)) throw new Error('duplicate key value violates unique constraint');
    Object.assign(c, input);
    return c;
  }
  async deleteBudgetCategory(id: number) {
    const before = this.budgetCategories.length;
    this.budgetCategories = this.budgetCategories.filter((x) => x.id !== id);
    this.budgetItems = this.budgetItems.filter((x) => x.categoryId !== id);
    this.budgetTransactions = this.budgetTransactions.filter((x) => x.categoryId !== id);
    return this.budgetCategories.length < before;
  }
  async createBudgetItem(categoryId: number, input: BudgetItemInput, fromMonth: string | null = null) {
    if (!this.budgetCategories.some((c) => c.id === categoryId)) return null;
    if (this.budgetItems.some((x) => x.categoryId === categoryId && x.name === input.name)) throw new Error('duplicate key value violates unique constraint');
    const item = {
      ...input, id: this.ids.take('item'), categoryId, position: this.budgetItems.filter((x) => x.categoryId === categoryId).length,
      fromMonth, untilMonth: null, changes: [],
    };
    this.budgetItems.push(item);
    return item;
  }
  async updateBudgetItem(id: number, input: Pick<BudgetItemInput, 'name' | 'note'> & Partial<BudgetItemInput>, schedule?: BudgetItemSchedule) {
    const item = this.budgetItems.find((x) => x.id === id);
    if (!item) return null;
    Object.assign(item, { name: input.name, note: input.note }, input.planned !== undefined && !schedule ? { planned: input.planned } : {}, schedule ? { ...schedule, changes: [...schedule.changes] } : {});
    return { ...item, changes: [...item.changes] };
  }
  async deleteBudgetItem(id: number) {
    const before = this.budgetItems.length;
    this.budgetItems = this.budgetItems.filter((x) => x.id !== id);
    this.budgetTransactions = this.budgetTransactions.map((t) => (t.itemId === id ? { ...t, itemId: null } : t));
    return this.budgetItems.length < before;
  }
  async listRewardPrograms() {
    return this.rewards.map((p) => ({ ...p, history: [...p.history] }));
  }
  async createRewardProgram(input: RewardProgramInput, startDate: string) {
    if (this.rewards.some((p) => p.name === input.name)) throw new Error('duplicate key value violates unique constraint');
    const p: RewardProgram = {
      ...input, id: this.ids.take('reward'), updatedAt: new Date().toISOString(),
      history: [{ id: this.ids.take('rewardEntry'), date: startDate, points: input.points, note: 'Starting balance' }],
    };
    this.rewards.push(p);
    return p;
  }
  async updateRewardProgram(id: number, input: RewardProgramInput, today: string) {
    const p = this.rewards.find((x) => x.id === id);
    if (!p) return null;
    if (this.rewards.some((x) => x.id !== id && x.name === input.name)) throw new Error('duplicate key value violates unique constraint');
    if (input.points !== p.points) p.history.unshift({ id: this.ids.take('rewardEntry'), date: today, points: input.points - p.points, note: 'Adjusted' });
    Object.assign(p, input, { updatedAt: new Date().toISOString() });
    return p;
  }
  async deleteRewardProgram(id: number) {
    const before = this.rewards.length;
    this.rewards = this.rewards.filter((x) => x.id !== id);
    return this.rewards.length < before;
  }
  async addRewardEntry(programId: number, entry: RewardEntryInput) {
    const p = this.rewards.find((x) => x.id === programId);
    if (!p) return null;
    const next = applyEntry(p, entry);
    if (!next) return 'insufficient' as const;
    Object.assign(p, next, { updatedAt: new Date().toISOString() });
    p.history.unshift({ id: this.ids.take('rewardEntry'), date: entry.date, points: entry.points, note: entry.note });
    p.history.sort((a, b) => b.date.localeCompare(a.date) || b.id - a.id);
    return p;
  }
  async listBudgetAccounts() {
    return [...this.budgetAccounts].sort((a, b) => a.position - b.position || a.id - b.id);
  }
  async createBudgetAccount(input: BudgetAccountInput & { referenceKey?: string | null }) {
    if (this.budgetAccounts.some((a) => a.kind === input.kind && a.name === input.name)) throw new Error('duplicate key value violates unique constraint');
    const a: StoredBudgetAccount = {
      id: this.ids.take('account'), kind: input.kind, name: input.name, balance: input.balance, currency: input.currency ?? 'INR',
      balanceUpdatedAt: input.balance === null ? null : new Date().toISOString(), referenceKey: input.referenceKey ?? null,
      position: this.budgetAccounts.length,
    };
    this.budgetAccounts.push(a);
    return a;
  }
  async updateBudgetAccount(id: number, input: BudgetAccountInput) {
    const a = this.budgetAccounts.find((x) => x.id === id);
    if (!a) return null;
    if (this.budgetAccounts.some((x) => x.id !== id && x.kind === input.kind && x.name === input.name)) throw new Error('duplicate key value violates unique constraint');
    for (const t of this.budgetTransactions) {
      if (t.account?.kind === a.kind && t.account.name === a.name) t.account = { kind: input.kind, name: input.name };
    }
    for (const t of this.budgetTransfers) {
      if (t.from.kind === a.kind && t.from.name === a.name) t.from = { kind: input.kind, name: input.name };
      if (t.to.kind === a.kind && t.to.name === a.name) t.to = { kind: input.kind, name: input.name };
    }
    // Saving a balance (even the same number) makes it the new starting point for recorded transactions.
    a.balanceUpdatedAt = input.balance === null ? null : new Date().toISOString();
    Object.assign(a, input);
    return a;
  }
  async deleteBudgetAccount(id: number) {
    const before = this.budgetAccounts.length;
    this.budgetAccounts = this.budgetAccounts.filter((x) => x.id !== id);
    return this.budgetAccounts.length < before;
  }
  async budgetLineHistory(itemId: number) {
    const by = new Map<string, { month: string; amount: number; count: number }>();
    for (const t of this.budgetTransactions.filter((x) => x.itemId === itemId)) {
      const m = t.date.slice(0, 7);
      const row = by.get(m) ?? { month: m, amount: 0, count: 0 };
      row.amount = Math.round((row.amount + t.amount) * 100) / 100;
      row.count++;
      by.set(m, row);
    }
    return [...by.values()].sort((a, b) => a.month.localeCompare(b.month));
  }
  async listBudgetTransactions(month: string) {
    return this.budgetTransactions
      .filter((t) => t.date.startsWith(`${month}-`))
      .sort((a, b) => b.date.localeCompare(a.date) || b.id - a.id);
  }
  async getBudgetTransaction(id: number) {
    return this.budgetTransactions.find((t) => t.id === id) ?? null;
  }
  async listBudgetTransactionsCreatedAfter(at: string) {
    const since = Date.parse(at);
    return this.budgetTransactions.filter((t) => Date.parse(t.createdAt) > since);
  }
  async createBudgetTransaction(input: BudgetTransactionInput) {
    const t = { ...input, id: this.ids.take('txn'), createdAt: new Date().toISOString() };
    this.budgetTransactions.push(t);
    return t;
  }
  async updateBudgetTransaction(id: number, input: BudgetTransactionInput) {
    const t = this.budgetTransactions.find((x) => x.id === id);
    if (!t) return null;
    Object.assign(t, input);
    return t;
  }
  async deleteBudgetTransaction(id: number) {
    const before = this.budgetTransactions.length;
    this.budgetTransactions = this.budgetTransactions.filter((x) => x.id !== id);
    return this.budgetTransactions.length < before;
  }
  async listBudgetTransfers(month: string) {
    return this.budgetTransfers.filter((t) => t.date.startsWith(month)).sort((a, b) => b.date.localeCompare(a.date) || b.id - a.id).map((t) => ({ ...t }));
  }
  async listBudgetTransfersCreatedAfter(at: string) {
    const since = Date.parse(at);
    return this.budgetTransfers.filter((t) => Date.parse(t.createdAt) > since).map((t) => ({ ...t }));
  }
  async createBudgetTransfer(input: BudgetTransferInput) {
    const t = { ...input, id: this.ids.take('transfer'), createdAt: new Date().toISOString() };
    this.budgetTransfers.push(t);
    return { ...t };
  }
  async updateBudgetTransfer(id: number, input: BudgetTransferInput) {
    const t = this.budgetTransfers.find((x) => x.id === id);
    if (!t) return null;
    Object.assign(t, input);
    return { ...t };
  }
  async deleteBudgetTransfer(id: number) {
    const before = this.budgetTransfers.length;
    this.budgetTransfers = this.budgetTransfers.filter((x) => x.id !== id);
    return this.budgetTransfers.length < before;
  }
  async savingsHistory(dataSource: DataSource, assetType: string): Promise<SavingsPoint[]> {
    return this.snapshots
      .filter((s) => s.dataSource === dataSource)
      .map((s) => ({
        capturedAt: s.capturedAt,
        accounts: s.holdings.filter((h) => h.assetType === assetType && h.currentValue !== null).map((h) => ({ name: h.assetName, balance: h.currentValue! })),
      }))
      .filter((p) => p.accounts.length > 0);
  }
}
