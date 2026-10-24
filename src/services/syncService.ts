import { computeAllocation, computeSummary } from '../domain/calculations.js';
import { extractLiabilities, extractReportedTotals, normalizeHoldings, SNAPSHOT_TO_HOLDINGS_CODE, snapshotTotalsAsInputs } from '../domain/normalize.js';
import { logger } from '../logger.js';
import type { PortfolioSource } from '../mcp/types.js';
import type { Repository, SyncRun, ToolInfo } from '../repositories/types.js';

export class SyncInProgressError extends Error {
  constructor() {
    super('A refresh is already running.');
  }
}

export class SyncService {
  private running: Promise<SyncRun> | null = null;
  /** Tools seen by the most recent successful connection test or sync. */
  lastKnownTools: ToolInfo[] = [];

  constructor(
    private readonly source: PortfolioSource,
    private readonly repo: Repository,
    private readonly options: { defaultCurrency: string; storeRawPayloads: boolean },
  ) {}

  get isRunning() {
    return this.running !== null;
  }

  async refresh(): Promise<SyncRun> {
    if (this.running) throw new SyncInProgressError();
    this.running = this.doRefresh().finally(() => {
      this.running = null;
    });
    return this.running;
  }

  private async doRefresh(): Promise<SyncRun> {
    const runId = await this.repo.startSyncRun(this.source.dataSource);
    let tools: ToolInfo[] = [];
    try {
      const fetched = await this.source.fetchPortfolio();
      tools = fetched.tools;
      this.lastKnownTools = tools;
      const warnings = [...fetched.warnings];

      if (this.options.storeRawPayloads) {
        for (const c of fetched.calls) await this.repo.saveRawPayload(runId, c.tool, c.args, c.payload);
      }

      const holdingsCalls = fetched.calls.filter((c) => c.role === 'holdings' && c.payload !== null);
      if (holdingsCalls.length === 0) {
        const error = 'No holdings data was returned by INDmoney MCP.';
        await this.repo.finishSyncRun(runId, { status: 'failed', error, warnings, tools });
        return (await this.repo.latestSyncRun(this.source.dataSource))!;
      }

      const snapshotCall = fetched.calls.find((c) => c.role === 'snapshot' && c.payload !== null);
      // Snapshot codes whose holdings call returned at least one row (IND_STOCK covers snapshot "STOCK").
      const covered = new Set<string>();
      for (const c of holdingsCalls) {
        const rows = (c.payload as { holdings?: unknown[] } | null)?.holdings;
        if (typeof c.args.asset_type === 'string' && Array.isArray(rows) && rows.length > 0) {
          covered.add(c.args.asset_type);
          for (const [snap, hold] of Object.entries(SNAPSHOT_TO_HOLDINGS_CODE)) if (hold === c.args.asset_type) covered.add(snap);
        }
      }
      const perTypeCalls = holdingsCalls.some((c) => typeof c.args.asset_type === 'string');
      const totalsOnly = snapshotCall && perTypeCalls ? snapshotTotalsAsInputs(snapshotCall.payload, covered) : [];

      const { holdings, report } = normalizeHoldings(
        [...holdingsCalls.map((c) => ({ payload: c.payload, assetType: c.assetType })), ...totalsOnly],
        this.options.defaultCurrency,
      );
      const failedTypes = holdingsCalls.length < fetched.calls.filter((c) => c.role === 'holdings').length;
      if (failedTypes) {
        warnings.push('Some asset types failed to load row-level holdings this time; their snapshot totals are shown instead. Refresh again in a minute.');
      }
      if (totalsOnly.length) {
        warnings.push(
          `${totalsOnly.length} asset type(s) are shown as a single total row from INDmoney's snapshot because no position-level data is available: ${totalsOnly.map((t) => t.assetType).join(', ')}.`,
        );
      }
      if (holdings.length === 0) {
        warnings.push(
          'The holdings response contained no rows this dashboard could recognise. Check raw_payloads in Postgres and the unmapped fields list.',
        );
      }
      const reported = snapshotCall
        ? extractReportedTotals(snapshotCall.payload)
        : { netWorth: null, liabilities: null, totalCurrentValue: null, totalInvested: null };
      const summary = computeSummary(holdings, reported);

      // Cross-check against INDmoney's own total so gaps in row-level data are visible.
      if (reported.totalCurrentValue && summary.totalCurrentValue !== null) {
        const diff = summary.totalCurrentValue - reported.totalCurrentValue;
        if (Math.abs(diff) / reported.totalCurrentValue > 0.01) {
          const fmt = (n: number) => `₹${Math.round(n).toLocaleString('en-IN')}`;
          warnings.push(
            `Holdings add up to ${fmt(summary.totalCurrentValue)}, but INDmoney reports a total current value of ${fmt(reported.totalCurrentValue)} (difference ${fmt(diff)}). Some asset types may not return row-level holdings.`,
          );
        }
      }

      await this.repo.saveSnapshot({
        syncRunId: runId,
        capturedAt: new Date().toISOString(),
        dataSource: this.source.dataSource,
        summary,
        allocation: computeAllocation(holdings),
        holdings,
        liabilities: snapshotCall ? extractLiabilities(snapshotCall.payload) : null,
      });

      const allWarnings = [...warnings, ...report.warnings];
      const hardProblems = fetched.calls.some((c) => c.error) || holdings.length === 0 || !snapshotCall;
      await this.repo.finishSyncRun(runId, {
        status: hardProblems ? 'partial' : 'success',
        warnings: allWarnings,
        tools,
        report,
      });
      logger.info('Sync finished', { runId, holdings: holdings.length, status: hardProblems ? 'partial' : 'success' });
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      logger.warn('Sync failed', { runId, error: message });
      await this.repo.finishSyncRun(runId, { status: 'failed', error: message, warnings: [], tools });
    }
    return (await this.repo.latestSyncRun(this.source.dataSource))!;
  }
}
