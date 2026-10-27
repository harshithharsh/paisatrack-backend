import type pg from 'pg';
import type { DataSource, Holding } from '../domain/types.js';
import type { Goal, GoalBaseline, GoalInput } from '../domain/goals.js';
import type { ManualInvestment, ManualInvestmentInput } from '../domain/manual.js';
import type { ManualLiability, ManualLiabilityInput } from '../domain/manualLiabilities.js';
import type { PerformancePoint, Repository, Snapshot, SyncRun } from './types.js';

const num = (v: unknown): number | null => (v === null || v === undefined ? null : Number(v));
const iso = (v: unknown): string | null => (v instanceof Date ? v.toISOString() : v ? String(v) : null);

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

const GOAL_COLUMNS = `id, name, target_amount, to_char(target_date, 'YYYY-MM-DD') AS target_date, asset_types, holdings,
  start_amount, to_char(start_date, 'YYYY-MM-DD') AS start_date, closed_at, closed_amount, enabled, created_at, updated_at`;

function toGoal(r: Record<string, unknown>): Goal {
  return {
    id: r.id as number,
    name: r.name as string,
    targetAmount: Number(r.target_amount),
    targetDate: r.target_date as string,
    assetTypes: r.asset_types as string[],
    holdings: (r.holdings as Goal['holdings']) ?? [],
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

function toManual(r: Record<string, unknown>): ManualInvestment {
  return {
    id: r.id as number,
    name: r.name as string,
    assetType: r.asset_type as string,
    quantity: num(r.quantity),
    investedAmount: num(r.invested_amount),
    currentValue: Number(r.current_value),
    createdAt: iso(r.created_at)!,
    updatedAt: iso(r.updated_at)!,
  };
}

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

  async startSyncRun(dataSource: DataSource) {
    const { rows } = await this.pool.query(
      `INSERT INTO sync_runs (status, data_source) VALUES ('running', $1) RETURNING id`,
      [dataSource],
    );
    return rows[0].id as number;
  }

  async finishSyncRun(id: number, r: Parameters<Repository['finishSyncRun']>[1]) {
    await this.pool.query(
      `UPDATE sync_runs SET status = $2, error = $3, warnings = $4, tools = $5, report = $6, finished_at = now()
       WHERE id = $1`,
      [id, r.status, r.error ?? null, JSON.stringify(r.warnings), JSON.stringify(r.tools), r.report ? JSON.stringify(r.report) : null],
    );
  }

  async saveRawPayload(syncRunId: number, toolName: string, args: unknown, payload: unknown) {
    await this.pool.query(
      'INSERT INTO raw_payloads (sync_run_id, tool_name, arguments, payload) VALUES ($1, $2, $3, $4)',
      [syncRunId, toolName, JSON.stringify(args ?? {}), JSON.stringify(payload ?? null)],
    );
  }

  async saveSnapshot(s: Snapshot) {
    const client = await this.pool.connect();
    try {
      await client.query('BEGIN');
      const { rows } = await client.query(
        `INSERT INTO portfolio_snapshots (sync_run_id, captured_at, data_source, summary, allocation, liabilities)
         VALUES ($1, $2, $3, $4, $5, $6) RETURNING id`,
        [s.syncRunId, s.capturedAt, s.dataSource, JSON.stringify(s.summary), JSON.stringify(s.allocation),
          s.liabilities ? JSON.stringify(s.liabilities) : null],
      );
      const snapshotId = rows[0].id;
      for (const h of s.holdings) {
        await client.query(
          `INSERT INTO holdings (snapshot_id, holding_key, asset_name, asset_type, symbol, broker, currency,
             currency_assumed, quantity, invested_amount, current_value, profit_loss, return_pct, day_change, source)
           VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13,$14,$15)`,
          [snapshotId, h.id, h.assetName, h.assetType, h.symbol, h.broker, h.currency, h.currencyAssumed,
            h.quantity, h.investedAmount, h.currentValue, h.profitLoss, h.returnPct, h.dayChange ?? null, h.source ?? null],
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
    const { rows } = await this.pool.query('SELECT * FROM sync_runs WHERE data_source = $1 ORDER BY id DESC LIMIT 1', [dataSource]);
    return rows[0] ? toSyncRun(rows[0]) : null;
  }

  async lastSuccessfulSync(dataSource: DataSource) {
    const { rows } = await this.pool.query(
      `SELECT * FROM sync_runs WHERE data_source = $1 AND status IN ('success', 'partial') ORDER BY id DESC LIMIT 1`,
      [dataSource],
    );
    return rows[0] ? toSyncRun(rows[0]) : null;
  }

  async latestSnapshot(dataSource: DataSource): Promise<Snapshot | null> {
    const { rows } = await this.pool.query(
      'SELECT * FROM portfolio_snapshots WHERE data_source = $1 ORDER BY id DESC LIMIT 1',
      [dataSource],
    );
    const s = rows[0];
    if (!s) return null;
    const h = await this.pool.query('SELECT * FROM holdings WHERE snapshot_id = $1 ORDER BY current_value DESC NULLS LAST', [s.id]);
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
      `SELECT captured_at, summary FROM portfolio_snapshots WHERE data_source = $1
       ORDER BY captured_at DESC LIMIT $2`,
      [dataSource, limit],
    );
    return rows.reverse().map((r) => ({
      capturedAt: iso(r.captured_at)!,
      totalCurrentValue: r.summary.totalCurrentValue ?? null,
      totalInvested: r.summary.totalInvested ?? null,
      totalProfitLoss: r.summary.totalProfitLoss ?? null,
    }));
  }

  async listGoals() {
    const { rows } = await this.pool.query(`SELECT ${GOAL_COLUMNS} FROM goals ORDER BY target_date, id`);
    return rows.map(toGoal);
  }

  async createGoal(g: GoalInput, b: GoalBaseline) {
    const { rows } = await this.pool.query(
      `INSERT INTO goals (name, target_amount, target_date, asset_types, holdings, start_amount, start_date)
       VALUES ($1, $2, $3, $4, $5, $6, $7) RETURNING ${GOAL_COLUMNS}`,
      [g.name, g.targetAmount, g.targetDate, g.assetTypes, JSON.stringify(g.holdings), b.startAmount, b.startDate],
    );
    return toGoal(rows[0]);
  }

  async updateGoal(id: number, g: GoalInput, b?: GoalBaseline) {
    const { rows } = await this.pool.query(
      `UPDATE goals SET name = $2, target_amount = $3, target_date = $4, asset_types = $5, holdings = $9,
         start_amount = CASE WHEN $6::boolean THEN $7::numeric ELSE start_amount END,
         start_date = CASE WHEN $6::boolean THEN $8::date ELSE start_date END,
         updated_at = now()
       WHERE id = $1 RETURNING ${GOAL_COLUMNS}`,
      [id, g.name, g.targetAmount, g.targetDate, g.assetTypes, b !== undefined, b?.startAmount ?? null, b?.startDate ?? null,
        JSON.stringify(g.holdings)],
    );
    return rows[0] ? toGoal(rows[0]) : null;
  }

  async deleteGoal(id: number) {
    const { rowCount } = await this.pool.query('DELETE FROM goals WHERE id = $1', [id]);
    return (rowCount ?? 0) > 0;
  }

  async setGoalClosed(id: number, closed: { closedAmount: number } | null) {
    const { rows } = await this.pool.query(
      `UPDATE goals SET closed_at = CASE WHEN $2::boolean THEN now() ELSE NULL END,
         closed_amount = $3::numeric, updated_at = now()
       WHERE id = $1 RETURNING ${GOAL_COLUMNS}`,
      [id, closed !== null, closed?.closedAmount ?? null],
    );
    return rows[0] ? toGoal(rows[0]) : null;
  }

  async setGoalEnabled(id: number, enabled: boolean) {
    const { rows } = await this.pool.query(
      `UPDATE goals SET enabled = $2, updated_at = now() WHERE id = $1 RETURNING ${GOAL_COLUMNS}`,
      [id, enabled],
    );
    return rows[0] ? toGoal(rows[0]) : null;
  }

  async listManualInvestments() {
    const { rows } = await this.pool.query('SELECT * FROM manual_investments ORDER BY current_value DESC, id');
    return rows.map(toManual);
  }

  async createManualInvestment(m: ManualInvestmentInput) {
    const { rows } = await this.pool.query(
      `INSERT INTO manual_investments (name, asset_type, quantity, invested_amount, current_value)
       VALUES ($1, $2, $3, $4, $5) RETURNING *`,
      [m.name, m.assetType, m.quantity, m.investedAmount, m.currentValue],
    );
    return toManual(rows[0]);
  }

  async updateManualInvestment(id: number, m: ManualInvestmentInput) {
    const { rows } = await this.pool.query(
      `UPDATE manual_investments SET name = $2, asset_type = $3, quantity = $4, invested_amount = $5,
         current_value = $6, updated_at = now() WHERE id = $1 RETURNING *`,
      [id, m.name, m.assetType, m.quantity, m.investedAmount, m.currentValue],
    );
    return rows[0] ? toManual(rows[0]) : null;
  }

  async deleteManualInvestment(id: number) {
    const { rowCount } = await this.pool.query('DELETE FROM manual_investments WHERE id = $1', [id]);
    return (rowCount ?? 0) > 0;
  }

  async listManualLiabilities() {
    const { rows } = await this.pool.query(`SELECT ${LIABILITY_COLUMNS} FROM manual_liabilities ORDER BY amount DESC, id`);
    return rows.map(toManualLiability);
  }

  async createManualLiability(m: ManualLiabilityInput) {
    const { rows } = await this.pool.query(
      `INSERT INTO manual_liabilities (name, kind, lender, amount, due_date) VALUES ($1, $2, $3, $4, $5) RETURNING ${LIABILITY_COLUMNS}`,
      [m.name, m.kind, m.lender, m.amount, m.dueDate],
    );
    return toManualLiability(rows[0]);
  }

  async updateManualLiability(id: number, m: ManualLiabilityInput) {
    const { rows } = await this.pool.query(
      `UPDATE manual_liabilities SET name = $2, kind = $3, lender = $4, amount = $5, due_date = $6, updated_at = now()
       WHERE id = $1 RETURNING ${LIABILITY_COLUMNS}`,
      [id, m.name, m.kind, m.lender, m.amount, m.dueDate],
    );
    return rows[0] ? toManualLiability(rows[0]) : null;
  }

  async deleteManualLiability(id: number) {
    const { rowCount } = await this.pool.query('DELETE FROM manual_liabilities WHERE id = $1', [id]);
    return (rowCount ?? 0) > 0;
  }
}
