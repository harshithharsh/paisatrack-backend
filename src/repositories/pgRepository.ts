import type pg from 'pg';
import { applyEntry, type RewardEntryInput, type RewardProgram, type RewardProgramInput } from '../domain/rewards.js';
import { PHYSICAL_ASSET_TYPES } from '../domain/calculations.js';
import type { AllocationSlice, DataSource, Holding } from '../domain/types.js';
import type { Goal, GoalBaseline, GoalInput } from '../domain/goals.js';
import type { ManualInvestment, ManualInvestmentInput, ManualPrice } from '../domain/manual.js';
import type { ManualLiability, ManualLiabilityInput } from '../domain/manualLiabilities.js';
import type {
  AccountKind, BudgetAccountInput, StoredBudgetAccount, BudgetCategory, BudgetItem, BudgetKind, BudgetItemInput, BudgetTransaction, BudgetTransactionInput, SavingsPoint, BudgetItemSchedule, PlanChange, BudgetTransfer, BudgetTransferInput,
} from '../domain/budget.js';
import type { ApplicationError, PerformancePoint, Repository, Snapshot, SyncRun, User, UserRepository } from './types.js';
import { OWNER_ID } from './types.js';

const num = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v));
const iso = (v: unknown): string | null => (v instanceof Date ? v.toISOString() : v ? String(v) : null);
/** A DATE column as YYYY-MM-DD. node-pg reads DATE as local midnight, so the local parts are the stored day. */
const dateOnly = (v: unknown): string | null => {
  if (v instanceof Date) return `${v.getFullYear()}-${String(v.getMonth() + 1).padStart(2, '0')}-${String(v.getDate()).padStart(2, '0')}`;
  return v ? String(v).slice(0, 10) : null;
};

function toSyncRun(r: Record<string, unknown>): SyncRun {
  return {
    id: r.id as number,
    startedAt: iso(r.started_at)!,
    finishedAt: iso(r.finished_at),
    status: r.status as SyncRun['status'],
    dataSource: r.data_source as DataSource,
    error: (r.error as string) ?? null,
    warnings: (r.warnings as string[]) ?? [],
    tools: (r.tools as SyncRun['tools']) ?? [],
    report: (r.report as SyncRun['report']) ?? null,
  };
}

const GOAL_COLUMNS = `id, name, kind, target_amount, to_char(target_date, 'YYYY-MM-DD') AS target_date, asset_types, holdings,
  liabilities, budget_item_ids, reward_ids,
  start_amount, to_char(start_date, 'YYYY-MM-DD') AS start_date, closed_at, closed_amount, enabled, created_at, updated_at`;

function toGoal(r: Record<string, unknown>): Goal {
  return {
    id: r.id as number,
    name: r.name as string,
    kind: (r.kind as Goal['kind']) ?? 'save',
    targetAmount: Number(r.target_amount),
    targetDate: r.target_date as string,
    assetTypes: r.asset_types as string[],
    holdings: (r.holdings as Goal['holdings']) ?? [],
    liabilities: (r.liabilities as Goal['liabilities']) ?? [],
    budgetItemIds: (r.budget_item_ids as number[]) ?? [],
    rewardIds: (r.reward_ids as number[]) ?? [],
    startAmount: num(r.start_amount),
    startDate: r.start_date as string,
    closedAt: iso(r.closed_at),
    closedAmount: num(r.closed_amount),
    enabled: r.enabled as boolean,
    createdAt: iso(r.created_at)!,
    updatedAt: iso(r.updated_at)!,
  };
}

const LIABILITY_COLUMNS = `id, name, kind, lender, amount, to_char(due_date, 'YYYY-MM-DD') AS due_date, created_at, updated_at`;

function toManualLiability(r: Record<string, unknown>): ManualLiability {
  return {
    id: r.id as number,
    name: r.name as string,
    kind: r.kind as ManualLiability['kind'],
    lender: (r.lender as string) ?? null,
    amount: Number(r.amount),
    dueDate: (r.due_date as string) ?? null,
    createdAt: iso(r.created_at)!,
    updatedAt: iso(r.updated_at)!,
  };
}

function toBudgetItem(r: Record<string, unknown>): BudgetItem {
  return {
    id: r.id as number,
    categoryId: r.category_id as number,
    name: r.name as string,
    planned: Number(r.planned),
    note: (r.note as string) ?? null,
    position: r.position as number,
    fromMonth: (r.from_month as string) ?? null,
    untilMonth: (r.until_month as string) ?? null,
    changes: ((r.plan_changes as PlanChange[]) ?? []).map((c) => ({ from: c.from, planned: Number(c.planned) })),
  };
}

const TRANSFER_COLUMNS = `id, to_char(txn_date, 'YYYY-MM-DD') AS txn_date, amount, from_kind, from_name, to_kind, to_name, note, created_at`;

function toTransfer(r: Record<string, unknown>): BudgetTransfer {
  return {
    id: r.id as number,
    date: r.txn_date as string,
    amount: Number(r.amount),
    from: { kind: r.from_kind as BudgetTransfer['from']['kind'], name: r.from_name as string },
    to: { kind: r.to_kind as BudgetTransfer['to']['kind'], name: r.to_name as string },
    note: (r.note as string) ?? null,
    createdAt: (r.created_at as Date).toISOString(),
  };
}

function toTransaction(r: Record<string, unknown>): BudgetTransaction {
  return {
    id: r.id as number,
    date: r.txn_date as string,
    amount: Number(r.amount),
    categoryId: r.category_id as number,
    itemId: (r.item_id as number) ?? null,
    account: r.account_kind ? { kind: r.account_kind as AccountKind, name: r.account_name as string } : null,
    description: (r.description as string) ?? null,
    currency: (r.currency as BudgetTransaction['currency']) ?? 'INR',
    foreignAmount: num(r.foreign_amount),
    fxRate: num(r.fx_rate),
    createdAt: iso(r.created_at)!,
  };
}

/**
 * A snapshot's financial-assets totals (everything but real estate and vehicles). Syncs that predate the
 * stored `financial` summary are worked out from their allocation, which has no invested amounts.
 */
function financialTotals(summary: { financial?: { totalCurrentValue?: number | null; totalInvested?: number | null } }, allocation: AllocationSlice[] | null) {
  if (summary.financial) {
    return { financialCurrentValue: summary.financial.totalCurrentValue ?? null, financialInvested: summary.financial.totalInvested ?? null };
  }
  const value = (allocation ?? []).filter((a) => !PHYSICAL_ASSET_TYPES.has(a.assetType)).reduce((t, a) => t + (a.currentValue ?? 0), 0);
  return { financialCurrentValue: allocation?.length ? Math.round(value * 100) / 100 : null, financialInvested: null };
}

const REWARD_COLUMNS = `id, name, points, value_inr, to_char(expires_on, 'YYYY-MM-DD') AS expires_on, updated_at`;

function toReward(r: Record<string, unknown>, entries: Record<string, unknown>[]): RewardProgram {
  return {
    id: r.id as number,
    name: r.name as string,
    points: Number(r.points),
    value: num(r.value_inr),
    expiresOn: (r.expires_on as string) ?? null,
    updatedAt: iso(r.updated_at)!,
    history: entries.map((e) => ({ id: e.id as number, date: e.entry_date as string, points: Number(e.points), note: (e.note as string) ?? null })),
  };
}

const ACCOUNT_COLUMNS = 'id, kind, name, balance, currency, balance_updated_at, reference_key, position';

function toAccount(r: Record<string, unknown>): StoredBudgetAccount {
  return {
    id: r.id as number,
    kind: r.kind as AccountKind,
    name: r.name as string,
    balance: num(r.balance),
    currency: (r.currency as StoredBudgetAccount['currency']) ?? 'INR',
    balanceUpdatedAt: iso(r.balance_updated_at),
    referenceKey: (r.reference_key as string) ?? null,
    position: r.position as number,
  };
}

const TXN_COLUMNS = `id, to_char(txn_date, 'YYYY-MM-DD') AS txn_date, amount, category_id, item_id, account_kind, account_name, description,
  currency, foreign_amount, fx_rate, created_at`;

function toManual(r: Record<string, unknown>): ManualInvestment {
  return {
    id: r.id as number,
    name: r.name as string,
    assetType: r.asset_type as string,
    quantity: num(r.quantity),
    investedAmount: num(r.invested_amount),
    currentValue: Number(r.current_value),
    priceKind: (r.price_kind as ManualInvestment['priceKind']) ?? null,
    priceRef: (r.price_ref as string | null) ?? null,
    lastPrice: num(r.last_price),
    prevClose: num(r.prev_close),
    priceAt: iso(r.price_at),
    deposit: r.maturity_date
      ? { startDate: dateOnly(r.deposit_start), maturityDate: dateOnly(r.maturity_date)!, interestRate: Number(r.interest_rate) }
      : null,
    createdAt: iso(r.created_at)!,
    updatedAt: iso(r.updated_at)!,
  };
}

function toUser(r: Record<string, unknown>): User {
  return {
    id: r.id as number,
    name: r.name as string,
    email: (r.email as string) ?? null,
    passwordHash: r.password_hash as string,
    passwordSalt: r.password_salt as string,
    createdAt: iso(r.created_at)!,
    googleSub: (r.google_sub as string) ?? null,
  };
}

/** Accounts, sessions and app secrets. Financial data is only reachable through forUser(). */
export class PgRepository implements Repository {
  constructor(private readonly pool: pg.Pool) {}

  async ping() {
    try {
      await this.pool.query('SELECT 1');
      return true;
    } catch {
      return false;
    }
  }

  async usersWithPricedInvestments() {
    const { rows } = await this.pool.query('SELECT DISTINCT user_id FROM manual_investments WHERE price_kind IS NOT NULL ORDER BY user_id');
    return rows.map((r) => Number(r.user_id));
  }

  async recordApplicationError(e: ApplicationError) {
    await this.pool.query(
      `INSERT INTO application_error_log (method, path, status, error_code, error_name, message, stack, user_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8)`,
      [e.method, e.path, e.status, e.errorCode, e.errorName, e.message, e.stack, e.userId],
    );
    await this.pool.query(`DELETE FROM application_error_log WHERE occurred_at < now() - interval '90 days'`);
  }

  async usersWithIndmoneySignIn() {
    const { rows } = await this.pool.query(`SELECT user_id FROM user_secrets WHERE key = 'indmoney.tokens' ORDER BY user_id`);
    return rows.map((r) => Number(r.user_id));
  }

  forUser(userId: number): UserRepository {
    return new PgUserRepository(this.pool, userId);
  }

  async getSecret(key: string) {
    const { rows } = await this.pool.query('SELECT value FROM oauth_secrets WHERE key = $1', [key]);
    return rows[0]?.value ?? null;
  }

  async setSecret(key: string, value: string) {
    await this.pool.query(
      `INSERT INTO oauth_secrets (key, value) VALUES ($1, $2)
       ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
      [key, value],
    );
  }

  async deleteSecrets(keys: string[]) {
    await this.pool.query('DELETE FROM oauth_secrets WHERE key = ANY($1)', [keys]);
  }

  async countUsers() {
    const { rows } = await this.pool.query('SELECT COUNT(*)::int AS n FROM users');
    return rows[0].n as number;
  }

  async getUser(id: number) {
    const { rows } = await this.pool.query('SELECT * FROM users WHERE id = $1', [id]);
    return rows[0] ? toUser(rows[0]) : null;
  }

  async findUserByEmail(email: string) {
    const { rows } = await this.pool.query('SELECT * FROM users WHERE email = $1', [email.toLowerCase()]);
    return rows[0] ? toUser(rows[0]) : null;
  }

  async createUser(u: { name: string; email: string | null; passwordHash: string; passwordSalt: string }) {
    const { rows } = await this.pool.query(
      'INSERT INTO users (name, email, password_hash, password_salt) VALUES ($1, $2, $3, $4) RETURNING *',
      [u.name, u.email?.toLowerCase() ?? null, u.passwordHash, u.passwordSalt],
    );
    return toUser(rows[0]);
  }

  async setUserEmail(id: number, email: string) {
    const { rows } = await this.pool.query('UPDATE users SET email = $2 WHERE id = $1 RETURNING *', [id, email.toLowerCase()]);
    return rows[0] ? toUser(rows[0]) : null;
  }

  async setUserName(id: number, name: string) {
    const { rows } = await this.pool.query('UPDATE users SET name = $2 WHERE id = $1 RETURNING *', [id, name]);
    return rows[0] ? toUser(rows[0]) : null;
  }

  async findUserByGoogleSub(sub: string) {
    const { rows } = await this.pool.query('SELECT * FROM users WHERE google_sub = $1', [sub]);
    return rows[0] ? toUser(rows[0]) : null;
  }

  async setUserGoogleSub(id: number, sub: string) {
    const { rows } = await this.pool.query('UPDATE users SET google_sub = $2 WHERE id = $1 RETURNING *', [id, sub]);
    return rows[0] ? toUser(rows[0]) : null;
  }

  async createSession(userId: number, tokenHash: string, expiresAt: number, keep: number, now = Date.now()) {
    await this.pool.query(
      'INSERT INTO sessions (token_hash, user_id, expires_at, last_seen_at) VALUES ($1, $2, to_timestamp($3::double precision / 1000), to_timestamp($4::double precision / 1000))',
      [tokenHash, userId, expiresAt, now],
    );
    // Keep the user's newest sessions, and clear out expired ones while we are here.
    await this.pool.query(
      `DELETE FROM sessions WHERE expires_at <= now() OR (user_id = $1 AND token_hash NOT IN (
         SELECT token_hash FROM sessions WHERE user_id = $1 ORDER BY created_at DESC, token_hash LIMIT $2))`,
      [userId, keep],
    );
  }

  async findSession(tokenHash: string, now: number, idleMs: number) {
    const { rows } = await this.pool.query(
      `SELECT user_id, extract(epoch FROM last_seen_at) * 1000 AS seen FROM sessions
       WHERE token_hash = $1 AND expires_at > to_timestamp($2::double precision / 1000)`,
      [tokenHash, now],
    );
    if (!rows[0]) return null;
    const seen = Number(rows[0].seen);
    if (now - seen > idleMs) {
      await this.deleteSession(tokenHash);
      return null;
    }
    // Saved at most once a minute, so ordinary requests don't each write to the database.
    if (now - seen > 60_000) {
      await this.pool.query('UPDATE sessions SET last_seen_at = to_timestamp($2::double precision / 1000) WHERE token_hash = $1', [tokenHash, now]);
    }
    return { userId: rows[0].user_id as number };
  }

  async deleteSession(tokenHash: string) {
    await this.pool.query('DELETE FROM sessions WHERE token_hash = $1', [tokenHash]);
  }

  async deleteUser(id: number) {
    if (id === OWNER_ID) throw new Error('The owner account cannot be deleted');
    // Children before parents; all in one transaction so an account is never left half-deleted.
    const tables = ['reward_entries', 'reward_programs', 'budget_transfers', 'budget_transactions', 'budget_items', 'budget_categories', 'budget_accounts',
      'goals', 'holdings', 'raw_payloads', 'portfolio_snapshots', 'sync_runs', 'upstox_snapshots', 'manual_investments',
      'manual_liabilities', 'user_settings', 'user_secrets', 'sessions'];
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      for (const t of tables) await client.query(`DELETE FROM ${t} WHERE user_id = $1`, [id]);
      const { rowCount } = await client.query('DELETE FROM users WHERE id = $1', [id]);
      await client.query('COMMIT');
      return (rowCount ?? 0) > 0;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }
}

/** One user's data: every statement here is limited to `uid`. */
class PgUserRepository implements UserRepository {
  constructor(private readonly pool: pg.Pool, private readonly uid: number) {}

  get userId() {
    return this.uid;
  }

  async getSetting(key: string) {
    const { rows } = await this.pool.query('SELECT value FROM user_settings WHERE user_id = $1 AND key = $2', [this.uid, key]);
    return rows[0]?.value ?? null;
  }

  async setSetting(key: string, value: string) {
    await this.pool.query(
      `INSERT INTO user_settings (user_id, key, value) VALUES ($1, $2, $3)
       ON CONFLICT (user_id, key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
      [this.uid, key, value],
    );
  }

  async deleteSettings(keys: string[]) {
    await this.pool.query('DELETE FROM user_settings WHERE user_id = $1 AND key = ANY($2)', [this.uid, keys]);
  }

  async getSecret(key: string) {
    const { rows } = await this.pool.query('SELECT value FROM user_secrets WHERE user_id = $1 AND key = $2', [this.uid, key]);
    return rows[0]?.value ?? null;
  }

  async setSecret(key: string, value: string) {
    await this.pool.query(
      `INSERT INTO user_secrets (user_id, key, value) VALUES ($1, $2, $3)
       ON CONFLICT (user_id, key) DO UPDATE SET value = EXCLUDED.value, updated_at = now()`,
      [this.uid, key, value],
    );
  }

  async deleteSecrets(keys: string[]) {
    await this.pool.query('DELETE FROM user_secrets WHERE user_id = $1 AND key = ANY($2)', [this.uid, keys]);
  }

  async saveUpstoxSnapshot(rows: unknown[]) {
    const { rows: r } = await this.pool.query('INSERT INTO upstox_snapshots (rows, user_id) VALUES ($1, $2) RETURNING fetched_at', [JSON.stringify(rows), this.uid]);
    return { fetchedAt: new Date(r[0].fetched_at).toISOString() };
  }

  async latestUpstoxSnapshot() {
    const { rows } = await this.pool.query('SELECT fetched_at, rows FROM upstox_snapshots WHERE user_id = $1 ORDER BY fetched_at DESC, id DESC LIMIT 1', [this.uid]);
    return rows[0] ? { fetchedAt: new Date(rows[0].fetched_at).toISOString(), rows: rows[0].rows as unknown[] } : null;
  }

  async startSyncRun(dataSource: DataSource) {
    const { rows } = await this.pool.query(
      `INSERT INTO sync_runs (status, data_source, user_id) VALUES ('running', $1, $2) RETURNING id`,
      [dataSource, this.uid],
    );
    return rows[0].id as number;
  }

  async finishSyncRun(id: number, r: Parameters<UserRepository['finishSyncRun']>[1]) {
    await this.pool.query(
      `UPDATE sync_runs SET status = $2, error = $3, warnings = $4, tools = $5, report = $6, finished_at = now()
       WHERE id = $1 AND user_id = $7`,
      [id, r.status, r.error ?? null, JSON.stringify(r.warnings), JSON.stringify(r.tools), r.report ? JSON.stringify(r.report) : null, this.uid],
    );
  }

  async saveRawPayload(syncRunId: number, toolName: string, args: unknown, payload: unknown) {
    await this.pool.query(
      `INSERT INTO raw_payloads (sync_run_id, tool_name, arguments, payload, user_id)
       SELECT $1, $2, $3, $4, $5 WHERE EXISTS (SELECT 1 FROM sync_runs WHERE id = $1 AND user_id = $5)`,
      [syncRunId, toolName, JSON.stringify(args ?? {}), JSON.stringify(payload ?? null), this.uid],
    );
  }

  async saveSnapshot(s: Snapshot) {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const { rows } = await client.query(
        `INSERT INTO portfolio_snapshots (sync_run_id, captured_at, data_source, summary, allocation, liabilities, user_id)
         SELECT $1, $2, $3, $4, $5, $6, $7 WHERE EXISTS (SELECT 1 FROM sync_runs WHERE id = $1 AND user_id = $7) RETURNING id`,
        [s.syncRunId, s.capturedAt, s.dataSource, JSON.stringify(s.summary), JSON.stringify(s.allocation),
          s.liabilities ? JSON.stringify(s.liabilities) : null, this.uid],
      );
      if (!rows[0]) throw new Error(`Sync run ${s.syncRunId} not found`);
      const snapshotId = rows[0].id;
      for (const h of s.holdings) {
        await client.query(
          `INSERT INTO holdings (snapshot_id, holding_key, asset_name, asset_type, symbol, broker, currency,
             currency_assumed, quantity, invested_amount, current_value, profit_loss, return_pct, day_change, source, user_id)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15,$16)`,
          [snapshotId, h.id, h.assetName, h.assetType, h.symbol, h.broker, h.currency, h.currencyAssumed,
            h.quantity, h.investedAmount, h.currentValue, h.profitLoss, h.returnPct, h.dayChange ?? null, h.source ?? null, this.uid],
        );
      }
      await client.query('COMMIT');
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  async latestSyncRun(dataSource: DataSource) {
    const { rows } = await this.pool.query('SELECT * FROM sync_runs WHERE data_source = $1 AND user_id = $2 ORDER BY id DESC LIMIT 1', [dataSource, this.uid]);
    return rows[0] ? toSyncRun(rows[0]) : null;
  }

  async lastSuccessfulSync(dataSource: DataSource) {
    const { rows } = await this.pool.query(
      `SELECT * FROM sync_runs WHERE data_source = $1 AND user_id = $2 AND status IN ('success', 'partial') ORDER BY id DESC LIMIT 1`,
      [dataSource, this.uid],
    );
    return rows[0] ? toSyncRun(rows[0]) : null;
  }

  async latestSnapshot(dataSource: DataSource): Promise<Snapshot | null> {
    const { rows } = await this.pool.query(
      'SELECT * FROM portfolio_snapshots WHERE data_source = $1 AND user_id = $2 ORDER BY id DESC LIMIT 1',
      [dataSource, this.uid],
    );
    const s = rows[0];
    if (!s) return null;
    const h = await this.pool.query('SELECT * FROM holdings WHERE snapshot_id = $1 AND user_id = $2 ORDER BY current_value DESC NULLS LAST', [s.id, this.uid]);
    const holdings: Holding[] = h.rows.map((r) => ({
      id: r.holding_key,
      assetName: r.asset_name,
      assetType: r.asset_type,
      symbol: r.symbol,
      broker: r.broker,
      currency: r.currency,
      currencyAssumed: r.currency_assumed,
      quantity: num(r.quantity),
      investedAmount: num(r.invested_amount),
      currentValue: num(r.current_value),
      profitLoss: num(r.profit_loss),
      returnPct: num(r.return_pct),
      dayChange: num(r.day_change),
      ...(r.source ? { source: r.source } : {}),
    }));
    return {
      syncRunId: s.sync_run_id,
      capturedAt: iso(s.captured_at)!,
      dataSource: s.data_source,
      summary: s.summary,
      allocation: s.allocation,
      holdings,
      liabilities: s.liabilities ?? null,
    };
  }

  async performanceHistory(dataSource: DataSource, limit = 365): Promise<PerformancePoint[]> {
    const { rows } = await this.pool.query(
      `SELECT captured_at, summary, allocation FROM portfolio_snapshots WHERE data_source = $1 AND user_id = $3
       ORDER BY captured_at DESC LIMIT $2`,
      [dataSource, limit, this.uid],
    );
    return rows.reverse().map((r) => ({
      capturedAt: iso(r.captured_at)!,
      totalCurrentValue: r.summary.totalCurrentValue ?? null,
      totalInvested: r.summary.totalInvested ?? null,
      totalProfitLoss: r.summary.totalProfitLoss ?? null,
      ...financialTotals(r.summary, r.allocation),
    }));
  }


  async listGoals() {
    const { rows } = await this.pool.query(`SELECT ${GOAL_COLUMNS} FROM goals WHERE user_id = $1 ORDER BY position NULLS LAST, target_date, id`, [this.uid]);
    return rows.map(toGoal);
  }

  async createGoal(g: GoalInput, b: GoalBaseline) {
    const { rows } = await this.pool.query(
      `INSERT INTO goals (name, target_amount, target_date, asset_types, holdings, start_amount, start_date, kind, liabilities, budget_item_ids, user_id, reward_ids)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11, $12) RETURNING ${GOAL_COLUMNS}`,
      [g.name, g.targetAmount, g.targetDate, g.assetTypes, JSON.stringify(g.holdings), b.startAmount, b.startDate,
        g.kind, JSON.stringify(g.liabilities), g.budgetItemIds, this.uid, g.rewardIds ?? []],
    );
    return toGoal(rows[0]);
  }

  async updateGoal(id: number, g: GoalInput, b?: GoalBaseline) {
    const { rows } = await this.pool.query(
      `UPDATE goals SET name = $2, target_amount = $3, target_date = $4, asset_types = $5, holdings = $9,
         kind = $10, liabilities = $11, budget_item_ids = $12, reward_ids = $14,
         start_amount = CASE WHEN $6::boolean THEN $7::numeric ELSE start_amount END,
         start_date = CASE WHEN $6::boolean THEN $8::date ELSE start_date END,
         updated_at = now()
       WHERE id = $1 AND user_id = $13 RETURNING ${GOAL_COLUMNS}`,
      [id, g.name, g.targetAmount, g.targetDate, g.assetTypes, b !== undefined, b?.startAmount ?? null, b?.startDate ?? null,
        JSON.stringify(g.holdings), g.kind, JSON.stringify(g.liabilities), g.budgetItemIds, this.uid, g.rewardIds ?? []],
    );
    return rows[0] ? toGoal(rows[0]) : null;
  }

  async deleteGoal(id: number) {
    const { rowCount } = await this.pool.query('DELETE FROM goals WHERE id = $1 AND user_id = $2', [id, this.uid]);
    return (rowCount ?? 0) > 0;
  }

  async setGoalClosed(id: number, closed: { closedAmount: number } | null) {
    const { rows } = await this.pool.query(
      `UPDATE goals SET closed_at = CASE WHEN $2::boolean THEN now() ELSE NULL END,
         closed_amount = $3::numeric, updated_at = now()
       WHERE id = $1 AND user_id = $4 RETURNING ${GOAL_COLUMNS}`,
      [id, closed !== null, closed?.closedAmount ?? null, this.uid],
    );
    return rows[0] ? toGoal(rows[0]) : null;
  }

  async setGoalEnabled(id: number, enabled: boolean) {
    const { rows } = await this.pool.query(
      `UPDATE goals SET enabled = $2, updated_at = now() WHERE id = $1 AND user_id = $3 RETURNING ${GOAL_COLUMNS}`,
      [id, enabled, this.uid],
    );
    return rows[0] ? toGoal(rows[0]) : null;
  }

  async reorderGoals(ids: number[]) {
    await this.pool.query(
      `UPDATE goals g SET position = CASE WHEN o.pos IS NULL THEN NULL ELSE o.pos - 1 END
       FROM goals x LEFT JOIN unnest($2::int[]) WITH ORDINALITY AS o(id, pos) ON o.id = x.id
       WHERE g.id = x.id AND g.user_id = $1`,
      [this.uid, ids],
    );
  }

  async listManualInvestments() {
    const { rows } = await this.pool.query('SELECT * FROM manual_investments WHERE user_id = $1 ORDER BY current_value DESC, id', [this.uid]);
    return rows.map(toManual);
  }

  async createManualInvestment(m: ManualInvestmentInput) {
    const { rows } = await this.pool.query(
      `INSERT INTO manual_investments (name, asset_type, quantity, invested_amount, current_value, user_id, price_kind, price_ref,
         deposit_start, maturity_date, interest_rate)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING *`,
      [m.name, m.assetType, m.quantity, m.investedAmount, m.currentValue, this.uid, m.priceKind ?? null, m.priceKind ? (m.priceRef ?? null) : null,
        m.deposit?.startDate ?? null, m.deposit?.maturityDate ?? null, m.deposit?.interestRate ?? null],
    );
    return toManual(rows[0]);
  }

  async updateManualInvestment(id: number, m: ManualInvestmentInput) {
    const { rows } = await this.pool.query(
      // $8 says whether the price link is being set; when it changes, the old saved price no longer applies.
      `UPDATE manual_investments SET name = $2, asset_type = $3, quantity = $4, invested_amount = $5,
         current_value = $6, updated_at = now(),
         price_kind = CASE WHEN $8 THEN $9::text ELSE price_kind END,
         price_ref = CASE WHEN $8 THEN $10::text ELSE price_ref END,
         last_price = CASE WHEN $8 AND (price_kind IS DISTINCT FROM $9::text OR price_ref IS DISTINCT FROM $10::text) THEN NULL ELSE last_price END,
         prev_close = CASE WHEN $8 AND (price_kind IS DISTINCT FROM $9::text OR price_ref IS DISTINCT FROM $10::text) THEN NULL ELSE prev_close END,
         price_at = CASE WHEN $8 AND (price_kind IS DISTINCT FROM $9::text OR price_ref IS DISTINCT FROM $10::text) THEN NULL ELSE price_at END,
         -- $11 says whether the deposit terms are being set (omitted = keep them).
         deposit_start = CASE WHEN $11 THEN $12::date ELSE deposit_start END,
         maturity_date = CASE WHEN $11 THEN $13::date ELSE maturity_date END,
         interest_rate = CASE WHEN $11 THEN $14::numeric ELSE interest_rate END
       WHERE id = $1 AND user_id = $7 RETURNING *`,
      [id, m.name, m.assetType, m.quantity, m.investedAmount, m.currentValue, this.uid,
        m.priceKind !== undefined, m.priceKind ?? null, m.priceKind ? (m.priceRef ?? null) : null,
        m.deposit !== undefined, m.deposit?.startDate ?? null, m.deposit?.maturityDate ?? null, m.deposit?.interestRate ?? null],
    );
    return rows[0] ? toManual(rows[0]) : null;
  }

  async setManualPrice(id: number, p: ManualPrice & { currentValue: number }) {
    const { rowCount } = await this.pool.query(
      `UPDATE manual_investments SET last_price = $2, prev_close = $3, price_at = $4, current_value = $5
       WHERE id = $1 AND user_id = $6 AND price_kind IS NOT NULL`,
      [id, p.lastPrice, p.prevClose, p.priceAt, p.currentValue, this.uid],
    );
    return (rowCount ?? 0) > 0;
  }

  async deleteManualInvestment(id: number) {
    const { rowCount } = await this.pool.query('DELETE FROM manual_investments WHERE id = $1 AND user_id = $2', [id, this.uid]);
    return (rowCount ?? 0) > 0;
  }

  async listManualLiabilities() {
    const { rows } = await this.pool.query(`SELECT ${LIABILITY_COLUMNS} FROM manual_liabilities WHERE user_id = $1 ORDER BY amount DESC, id`, [this.uid]);
    return rows.map(toManualLiability);
  }

  async createManualLiability(m: ManualLiabilityInput) {
    const { rows } = await this.pool.query(
      `INSERT INTO manual_liabilities (name, kind, lender, amount, due_date, user_id) VALUES ($1, $2, $3, $4, $5, $6) RETURNING ${LIABILITY_COLUMNS}`,
      [m.name, m.kind, m.lender, m.amount, m.dueDate, this.uid],
    );
    return toManualLiability(rows[0]);
  }

  async updateManualLiability(id: number, m: ManualLiabilityInput) {
    const { rows } = await this.pool.query(
      `UPDATE manual_liabilities SET name = $2, kind = $3, lender = $4, amount = $5, due_date = $6, updated_at = now()
       WHERE id = $1 AND user_id = $7 RETURNING ${LIABILITY_COLUMNS}`,
      [id, m.name, m.kind, m.lender, m.amount, m.dueDate, this.uid],
    );
    return rows[0] ? toManualLiability(rows[0]) : null;
  }

  async deleteManualLiability(id: number) {
    const { rowCount } = await this.pool.query('DELETE FROM manual_liabilities WHERE id = $1 AND user_id = $2', [id, this.uid]);
    return (rowCount ?? 0) > 0;
  }

  async getBudgetPlan() {
    const [c, it] = await Promise.all([
      this.pool.query('SELECT id, name, kind, position FROM budget_categories WHERE user_id = $1 ORDER BY position, id', [this.uid]),
      this.pool.query('SELECT * FROM budget_items WHERE user_id = $1 ORDER BY position, id', [this.uid]),
    ]);
    return { categories: c.rows as BudgetCategory[], items: it.rows.map(toBudgetItem) };
  }

  async createBudgetCategory(input: { name: string; kind: BudgetKind }) {
    const { rows } = await this.pool.query(
      `INSERT INTO budget_categories (name, kind, position, user_id)
       SELECT $1, $2, COALESCE(MAX(position) + 1, 0), $3 FROM budget_categories WHERE user_id = $3
       RETURNING id, name, kind, position`,
      [input.name, input.kind, this.uid],
    );
    return rows[0] as BudgetCategory;
  }

  async updateBudgetCategory(id: number, input: { name: string; kind: BudgetKind }) {
    const { rows } = await this.pool.query(
      'UPDATE budget_categories SET name = $2, kind = $3 WHERE id = $1 AND user_id = $4 RETURNING id, name, kind, position',
      [id, input.name, input.kind, this.uid],
    );
    return (rows[0] as BudgetCategory) ?? null;
  }

  async deleteBudgetCategory(id: number) {
    const { rowCount } = await this.pool.query('DELETE FROM budget_categories WHERE id = $1 AND user_id = $2', [id, this.uid]);
    return (rowCount ?? 0) > 0;
  }

  async createBudgetItem(categoryId: number, input: BudgetItemInput, fromMonth: string | null = null) {
    const { rows } = await this.pool.query(
      `INSERT INTO budget_items (category_id, name, planned, note, position, user_id, from_month)
       SELECT c.id, $2, $3, $4, (SELECT COALESCE(MAX(position) + 1, 0) FROM budget_items WHERE category_id = c.id), c.user_id, $6
       FROM budget_categories c WHERE c.id = $1 AND c.user_id = $5
       RETURNING *`,
      [categoryId, input.name, input.planned, input.note, this.uid, fromMonth],
    );
    return rows[0] ? toBudgetItem(rows[0]) : null;
  }

  async updateBudgetItem(id: number, input: Pick<BudgetItemInput, 'name' | 'note'> & Partial<BudgetItemInput>, schedule?: BudgetItemSchedule) {
    const { rows } = schedule
      ? await this.pool.query(
          `UPDATE budget_items SET name = $2, note = $3, planned = $4, from_month = $5, until_month = $6, plan_changes = $7
           WHERE id = $1 AND user_id = $8 RETURNING *`,
          [id, input.name, input.note, schedule.planned, schedule.fromMonth, schedule.untilMonth, JSON.stringify(schedule.changes), this.uid],
        )
      : await this.pool.query(
          'UPDATE budget_items SET name = $2, note = $3, planned = COALESCE($4, planned) WHERE id = $1 AND user_id = $5 RETURNING *',
          [id, input.name, input.note, input.planned ?? null, this.uid],
        );
    return rows[0] ? toBudgetItem(rows[0]) : null;
  }

  async deleteBudgetItem(id: number) {
    const { rowCount } = await this.pool.query('DELETE FROM budget_items WHERE id = $1 AND user_id = $2', [id, this.uid]);
    return (rowCount ?? 0) > 0;
  }

  async listBudgetTransactions(month: string) {
    const { rows } = await this.pool.query(
      `SELECT ${TXN_COLUMNS} FROM budget_transactions
       WHERE user_id = $2 AND txn_date >= to_date($1, 'YYYY-MM') AND txn_date < to_date($1, 'YYYY-MM') + interval '1 month'
       ORDER BY txn_date DESC, id DESC`,
      [month, this.uid],
    );
    return rows.map(toTransaction);
  }

  async getBudgetTransaction(id: number) {
    const { rows } = await this.pool.query(`SELECT ${TXN_COLUMNS} FROM budget_transactions WHERE id = $1 AND user_id = $2`, [id, this.uid]);
    return rows[0] ? toTransaction(rows[0]) : null;
  }

  async listBudgetTransactionsCreatedAfter(at: string) {
    const { rows } = await this.pool.query(`SELECT ${TXN_COLUMNS} FROM budget_transactions WHERE user_id = $2 AND created_at > $1::timestamptz`, [at, this.uid]);
    return rows.map(toTransaction);
  }

  async budgetLineHistory(itemId: number) {
    const { rows } = await this.pool.query(
      `SELECT to_char(txn_date, 'YYYY-MM') AS month, SUM(amount) AS amount, COUNT(*)::int AS count
       FROM budget_transactions WHERE item_id = $1 AND user_id = $2 GROUP BY 1 ORDER BY 1`,
      [itemId, this.uid],
    );
    return rows.map((r) => ({ month: r.month as string, amount: Math.round(Number(r.amount) * 100) / 100, count: r.count as number }));
  }

  async createBudgetTransaction(t: BudgetTransactionInput) {
    const { rows } = await this.pool.query(
      `INSERT INTO budget_transactions (txn_date, amount, category_id, item_id, account_kind, account_name, description, currency, foreign_amount, fx_rate, user_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8, $9, $10, $11) RETURNING ${TXN_COLUMNS}`,
      [t.date, t.amount, t.categoryId, t.itemId, t.account?.kind ?? null, t.account?.name ?? null, t.description, t.currency, t.foreignAmount, t.fxRate, this.uid],
    );
    return toTransaction(rows[0]);
  }

  async updateBudgetTransaction(id: number, t: BudgetTransactionInput) {
    const { rows } = await this.pool.query(
      `UPDATE budget_transactions SET txn_date = $2, amount = $3, category_id = $4, item_id = $5, account_kind = $6, account_name = $7, description = $8,
         currency = $9, foreign_amount = $10, fx_rate = $11
       WHERE id = $1 AND user_id = $12 RETURNING ${TXN_COLUMNS}`,
      [id, t.date, t.amount, t.categoryId, t.itemId, t.account?.kind ?? null, t.account?.name ?? null, t.description, t.currency, t.foreignAmount, t.fxRate, this.uid],
    );
    return rows[0] ? toTransaction(rows[0]) : null;
  }

  async listRewardPrograms() {
    const [programs, entries] = await Promise.all([
      this.pool.query(`SELECT ${REWARD_COLUMNS} FROM reward_programs WHERE user_id = $1 ORDER BY position, id`, [this.uid]),
      this.pool.query(`SELECT id, program_id, to_char(entry_date, 'YYYY-MM-DD') AS entry_date, points, note FROM reward_entries
                       WHERE user_id = $1 ORDER BY entry_date DESC, id DESC`, [this.uid]),
    ]);
    return programs.rows.map((r) => toReward(r, entries.rows.filter((e) => e.program_id === r.id)));
  }

  private async rewardById(client: pg.Pool, id: number) {
    const [p, e] = await Promise.all([
      client.query(`SELECT ${REWARD_COLUMNS} FROM reward_programs WHERE id = $1 AND user_id = $2`, [id, this.uid]),
      client.query(`SELECT id, program_id, to_char(entry_date, 'YYYY-MM-DD') AS entry_date, points, note FROM reward_entries
                    WHERE program_id = $1 AND user_id = $2 ORDER BY entry_date DESC, id DESC`, [id, this.uid]),
    ]);
    return p.rows[0] ? toReward(p.rows[0], e.rows) : null;
  }

  async createRewardProgram(input: RewardProgramInput, startDate: string) {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const { rows } = await client.query(
        `INSERT INTO reward_programs (name, points, value_inr, expires_on, position, user_id)
         SELECT $1, $2, $3, $4, COALESCE(MAX(position) + 1, 0), $5 FROM reward_programs WHERE user_id = $5 RETURNING id`,
        [input.name, input.points, input.value, input.expiresOn, this.uid],
      );
      await client.query(`INSERT INTO reward_entries (program_id, entry_date, points, note, user_id) VALUES ($1, $2, $3, 'Starting balance', $4)`,
        [rows[0].id, startDate, input.points, this.uid]);
      await client.query('COMMIT');
      return (await this.rewardById(this.pool, rows[0].id))!;
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  async updateRewardProgram(id: number, input: RewardProgramInput, today: string) {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const before = await client.query('SELECT points FROM reward_programs WHERE id = $1 AND user_id = $2 FOR UPDATE', [id, this.uid]);
      if (!before.rowCount) {
        await client.query('ROLLBACK');
        return null;
      }
      const diff = input.points - Number(before.rows[0].points);
      await client.query(
        'UPDATE reward_programs SET name = $2, points = $3, value_inr = $4, expires_on = $5, updated_at = now() WHERE id = $1 AND user_id = $6',
        [id, input.name, input.points, input.value, input.expiresOn, this.uid],
      );
      if (diff !== 0) {
        await client.query(`INSERT INTO reward_entries (program_id, entry_date, points, note, user_id) VALUES ($1, $2, $3, 'Adjusted', $4)`, [id, today, diff, this.uid]);
      }
      await client.query('COMMIT');
      return this.rewardById(this.pool, id);
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  async deleteRewardProgram(id: number) {
    const { rowCount } = await this.pool.query('DELETE FROM reward_programs WHERE id = $1 AND user_id = $2', [id, this.uid]);
    return (rowCount ?? 0) > 0;
  }

  async addRewardEntry(programId: number, entry: RewardEntryInput) {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const cur = await client.query(`SELECT ${REWARD_COLUMNS} FROM reward_programs WHERE id = $1 AND user_id = $2 FOR UPDATE`, [programId, this.uid]);
      if (!cur.rowCount) {
        await client.query('ROLLBACK');
        return null;
      }
      const next = applyEntry(toReward(cur.rows[0], []), entry);
      if (!next) {
        await client.query('ROLLBACK');
        return 'insufficient' as const;
      }
      await client.query('UPDATE reward_programs SET points = $2, value_inr = $3, expires_on = $4, updated_at = now() WHERE id = $1 AND user_id = $5',
        [programId, next.points, next.value, next.expiresOn, this.uid]);
      await client.query('INSERT INTO reward_entries (program_id, entry_date, points, note, user_id) VALUES ($1, $2, $3, $4, $5)',
        [programId, entry.date, entry.points, entry.note, this.uid]);
      await client.query('COMMIT');
      return this.rewardById(this.pool, programId);
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  async listBudgetAccounts() {
    const { rows } = await this.pool.query(`SELECT ${ACCOUNT_COLUMNS} FROM budget_accounts WHERE user_id = $1 ORDER BY position, id`, [this.uid]);
    return rows.map(toAccount);
  }

  async createBudgetAccount(a: BudgetAccountInput & { referenceKey?: string | null }) {
    const { rows } = await this.pool.query(
      `INSERT INTO budget_accounts (kind, name, balance, balance_updated_at, reference_key, position, currency, user_id)
       SELECT $1, $2, $3, CASE WHEN $3::numeric IS NULL THEN NULL ELSE now() END, $4, COALESCE(MAX(position) + 1, 0), $5, $6
       FROM budget_accounts WHERE user_id = $6
       RETURNING ${ACCOUNT_COLUMNS}`,
      [a.kind, a.name, a.balance, a.referenceKey ?? null, a.currency, this.uid],
    );
    return toAccount(rows[0]);
  }

  async updateBudgetAccount(id: number, a: BudgetAccountInput) {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const before = await client.query('SELECT kind, name FROM budget_accounts WHERE id = $1 AND user_id = $2 FOR UPDATE', [id, this.uid]);
      if (!before.rowCount) {
        await client.query('ROLLBACK');
        return null;
      }
      const { rows } = await client.query(
        `UPDATE budget_accounts SET kind = $2, name = $3, currency = $5,
           balance_updated_at = CASE WHEN $4::numeric IS NULL THEN NULL ELSE now() END,
           balance = $4
         WHERE id = $1 AND user_id = $6 RETURNING ${ACCOUNT_COLUMNS}`,
        [id, a.kind, a.name, a.balance, a.currency, this.uid],
      );
      // Transactions and transfers name their account, so a rename carries over to them.
      await client.query(
        'UPDATE budget_transactions SET account_kind = $3, account_name = $4 WHERE user_id = $5 AND account_kind = $1 AND account_name = $2',
        [before.rows[0].kind, before.rows[0].name, a.kind, a.name, this.uid],
      );
      await client.query(
        'UPDATE budget_transfers SET from_kind = $3, from_name = $4 WHERE user_id = $5 AND from_kind = $1 AND from_name = $2',
        [before.rows[0].kind, before.rows[0].name, a.kind, a.name, this.uid],
      );
      await client.query(
        'UPDATE budget_transfers SET to_kind = $3, to_name = $4 WHERE user_id = $5 AND to_kind = $1 AND to_name = $2',
        [before.rows[0].kind, before.rows[0].name, a.kind, a.name, this.uid],
      );
      await client.query('COMMIT');
      return toAccount(rows[0]);
    } catch (err) {
      await client.query('ROLLBACK');
      throw err;
    } finally {
      client.release();
    }
  }

  async deleteBudgetAccount(id: number) {
    const { rowCount } = await this.pool.query('DELETE FROM budget_accounts WHERE id = $1 AND user_id = $2', [id, this.uid]);
    return (rowCount ?? 0) > 0;
  }

  async deleteBudgetTransaction(id: number) {
    const { rowCount } = await this.pool.query('DELETE FROM budget_transactions WHERE id = $1 AND user_id = $2', [id, this.uid]);
    return (rowCount ?? 0) > 0;
  }

  async listBudgetTransfers(month: string) {
    const { rows } = await this.pool.query(
      `SELECT ${TRANSFER_COLUMNS} FROM budget_transfers
       WHERE user_id = $2 AND txn_date >= to_date($1, 'YYYY-MM') AND txn_date < to_date($1, 'YYYY-MM') + interval '1 month'
       ORDER BY txn_date DESC, id DESC`,
      [month, this.uid],
    );
    return rows.map(toTransfer);
  }

  async listBudgetTransfersCreatedAfter(at: string) {
    const { rows } = await this.pool.query(`SELECT ${TRANSFER_COLUMNS} FROM budget_transfers WHERE user_id = $2 AND created_at > $1::timestamptz`, [at, this.uid]);
    return rows.map(toTransfer);
  }

  async createBudgetTransfer(t: BudgetTransferInput) {
    const { rows } = await this.pool.query(
      `INSERT INTO budget_transfers (txn_date, amount, from_kind, from_name, to_kind, to_name, note, user_id)
       VALUES ($1, $2, $3, $4, $5, $6, $7, $8) RETURNING ${TRANSFER_COLUMNS}`,
      [t.date, t.amount, t.from.kind, t.from.name, t.to.kind, t.to.name, t.note, this.uid],
    );
    return toTransfer(rows[0]);
  }

  async updateBudgetTransfer(id: number, t: BudgetTransferInput) {
    const { rows } = await this.pool.query(
      `UPDATE budget_transfers SET txn_date = $2, amount = $3, from_kind = $4, from_name = $5, to_kind = $6, to_name = $7, note = $8
       WHERE id = $1 AND user_id = $9 RETURNING ${TRANSFER_COLUMNS}`,
      [id, t.date, t.amount, t.from.kind, t.from.name, t.to.kind, t.to.name, t.note, this.uid],
    );
    return rows[0] ? toTransfer(rows[0]) : null;
  }

  async deleteBudgetTransfer(id: number) {
    const { rowCount } = await this.pool.query('DELETE FROM budget_transfers WHERE id = $1 AND user_id = $2', [id, this.uid]);
    return (rowCount ?? 0) > 0;
  }

  async savingsHistory(dataSource: DataSource, assetType: string): Promise<SavingsPoint[]> {
    const { rows } = await this.pool.query(
      `SELECT s.captured_at, h.asset_name, h.current_value
       FROM portfolio_snapshots s JOIN holdings h ON h.snapshot_id = s.id
       WHERE s.user_id = $3 AND s.data_source = $1 AND h.asset_type = $2 AND h.current_value IS NOT NULL
       ORDER BY s.captured_at, h.asset_name`,
      [dataSource, assetType, this.uid],
    );
    const byTime = new Map<string, SavingsPoint>();
    for (const r of rows) {
      const at = iso(r.captured_at)!;
      if (!byTime.has(at)) byTime.set(at, { capturedAt: at, accounts: [] });
      byTime.get(at)!.accounts.push({ name: r.asset_name, balance: Number(r.current_value) });
    }
    return [...byTime.values()];
  }
}
