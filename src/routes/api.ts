import { Router, type Request, type Response, type NextFunction } from 'express';
import { missingLiveConfig, type Config } from '../config.js';
import { logger } from '../logger.js';
import { AuthorizationRequiredError, NotConfiguredError, type PortfolioSource } from '../mcp/types.js';
import type { Repository } from '../repositories/types.js';
import { UpstoxError, type UpstoxClient } from '../upstox/client.js';
import { manualToLiability } from '../domain/manualLiabilities.js';
import { portfolioView } from '../services/portfolioView.js';
import { SyncInProgressError, type SyncService } from '../services/syncService.js';

export interface ApiDeps {
  config: Config;
  repo: Repository;
  source: PortfolioSource;
  sync: SyncService;
  upstox: UpstoxClient;
}

type Handler = (req: Request, res: Response) => Promise<unknown>;
const wrap = (fn: Handler) => (req: Request, res: Response, next: NextFunction) => fn(req, res).catch(next);

const NO_DATA_REASON = 'No data has been synced yet. Connect INDmoney and press Refresh Data.';

export function apiRouter({ config, repo, source, sync, upstox }: ApiDeps): Router {
  const r = Router();

  r.get('/health', wrap(async (_req, res) => {
    const db = await repo.ping();
    res.status(db ? 200 : 503).json({ status: db ? 'ok' : 'degraded', database: db ? 'up' : 'down', mode: config.INDMONEY_MODE });
  }));

  // Summary, holdings and allocation merge the latest INDmoney sync with manual investments.
  r.get('/dashboard/summary', wrap(async (_req, res) => {
    const view = await portfolioView(repo, source.dataSource);
    if (!view.available) return res.json({ available: false, reason: NO_DATA_REASON, dataSource: source.dataSource });
    const run = await repo.lastSuccessfulSync(source.dataSource);
    res.json({
      available: true,
      dataSource: source.dataSource,
      asOf: view.snapshot?.capturedAt ?? null,
      summary: view.summary,
      notes: run?.warnings ?? [],
    });
  }));

  r.get('/portfolio/holdings', wrap(async (_req, res) => {
    const view = await portfolioView(repo, source.dataSource);
    if (!view.available) return res.json({ available: false, reason: NO_DATA_REASON, dataSource: source.dataSource, holdings: [] });
    res.json({ available: true, dataSource: source.dataSource, asOf: view.snapshot?.capturedAt ?? null, holdings: view.holdings });
  }));

  r.get('/portfolio/allocation', wrap(async (_req, res) => {
    const view = await portfolioView(repo, source.dataSource);
    if (!view.available) return res.json({ available: false, reason: NO_DATA_REASON, dataSource: source.dataSource, allocation: [] });
    res.json({
      available: view.allocation.length > 0,
      reason: view.allocation.length ? undefined : 'No holdings with an INR current value to allocate.',
      dataSource: source.dataSource,
      asOf: view.snapshot?.capturedAt ?? null,
      basis: 'Share of total current value across INR holdings that report a current value.',
      allocation: view.allocation,
    });
  }));

  // INDmoney's reported liabilities plus debts the user added by hand.
  r.get('/portfolio/liabilities', wrap(async (_req, res) => {
    const [snap, manualRows] = await Promise.all([repo.latestSnapshot(source.dataSource), repo.listManualLiabilities()]);
    const reported = snap?.liabilities ?? null;
    const manual = manualRows.map(manualToLiability);
    if (!reported && manual.length === 0) {
      return res.json({
        available: false,
        reason: snap ? 'INDmoney did not return liabilities in the last sync. Press Refresh Data, or add your own.' : NO_DATA_REASON,
        dataSource: source.dataSource,
        asOf: snap?.capturedAt ?? null,
        items: [],
      });
    }
    const add = (a: number | null | undefined, b: number) => (a == null ? (b ? b : null) : Math.round((a + b) * 100) / 100);
    const sumKind = (k: string) => manual.filter((m) => m.kind === k).reduce((x, m) => x + (m.amount ?? 0), 0);
    const manualTotal = Math.round(manual.reduce((x, m) => x + (m.amount ?? 0), 0) * 100) / 100;
    res.json({
      available: true,
      dataSource: source.dataSource,
      asOf: snap?.capturedAt ?? null,
      source: 'reported_by_indmoney',
      currency: 'INR',
      // Totals combine both sources; reported* and manual* keep them apart.
      total: add(reported?.total, manualTotal),
      loansTotal: add(reported?.loansTotal, sumKind('loan')),
      creditCardsTotal: add(reported?.creditCardsTotal, sumKind('credit_card')),
      otherTotal: sumKind('other') || null,
      reportedTotal: reported?.total ?? null,
      reportedItemsTotal: reported?.itemsTotal ?? null,
      manualTotal,
      items: [...(reported?.items ?? []), ...manual],
    });
  }));

  r.get('/portfolio/performance', wrap(async (_req, res) => {
    const points = await repo.performanceHistory(source.dataSource);
    res.json({
      available: points.length >= 2,
      dataSource: source.dataSource,
      source: 'local_sync_history',
      reason:
        points.length >= 2
          ? undefined
          : 'INDmoney MCP does not provide portfolio history. The chart builds from this app\'s own syncs and needs at least two.',
      note: 'Each point is the portfolio total captured by one Refresh, stored in Postgres. It is not INDmoney historical data.',
      points,
    });
  }));

  r.get('/connections/indmoney', wrap(async (_req, res) => {
    const [authorized, latest, lastOk] = await Promise.all([
      source.isAuthorized().catch(() => false),
      repo.latestSyncRun(source.dataSource),
      repo.lastSuccessfulSync(source.dataSource),
    ]);
    const method = source.authMethod();
    const missingConfig = missingLiveConfig(config);
    let status: string;
    if (method === 'mock') status = 'mock';
    else if (method === 'not_configured') status = 'not_configured';
    else if (!authorized) status = 'authorization_required';
    else if (latest?.status === 'failed') status = 'error';
    else if (!latest) status = 'authorized';
    else status = 'connected';

    const tools = sync.lastKnownTools.length ? sync.lastKnownTools : (latest?.tools ?? []);
    res.json({
      provider: 'INDmoney MCP',
      dataSource: source.dataSource,
      mode: config.INDMONEY_MODE,
      serverUrl: source.serverUrl,
      authMethod: method,
      scopes: config.INDMONEY_SCOPES.split(/\s+/),
      status,
      authorized,
      syncInProgress: sync.isRunning,
      missingConfig,
      lastSync: latest && {
        id: latest.id,
        status: latest.status,
        startedAt: latest.startedAt,
        finishedAt: latest.finishedAt,
        error: latest.error,
        warnings: latest.warnings,
        report: latest.report,
      },
      lastSuccessfulSyncAt: lastOk?.finishedAt ?? null,
      tools,
    });
  }));

  r.post('/connections/indmoney/test', wrap(async (_req, res) => {
    const started = Date.now();
    try {
      const tools = await source.listTools();
      sync.lastKnownTools = tools;
      res.json({ ok: true, latencyMs: Date.now() - started, toolCount: tools.length, tools });
    } catch (err) {
      res.status(err instanceof AuthorizationRequiredError ? 401 : 502).json({
        ok: false,
        latencyMs: Date.now() - started,
        error: { code: errorCode(err), message: safeMessage(err) },
      });
    }
  }));

  r.post('/connections/indmoney/authorize', wrap(async (_req, res) => {
    res.json(await source.startAuthorization());
  }));

  r.get('/connections/indmoney/callback', wrap(async (req, res) => {
    const target = new URL('/connections', config.FRONTEND_URL);
    const { code, state, error } = req.query as Record<string, string | undefined>;
    try {
      if (error) throw new Error(`INDmoney returned: ${error}`);
      if (!code) throw new Error('Missing authorization code');
      await source.completeAuthorization(code, state);
      target.searchParams.set('auth', 'success');
    } catch (err) {
      logger.warn('INDmoney authorization failed', { error: safeMessage(err) });
      target.searchParams.set('auth', 'error');
      target.searchParams.set('message', safeMessage(err).slice(0, 200));
    }
    res.redirect(target.toString());
  }));

  r.post('/connections/indmoney/disconnect', wrap(async (_req, res) => {
    await source.disconnect();
    sync.lastKnownTools = [];
    res.json({ ok: true });
  }));

  r.get('/connections/upstox', wrap(async (_req, res) => {
    const lastOk = await repo.lastSuccessfulSync(source.dataSource);
    const last = lastOk?.report?.upstox ?? null;
    res.json({
      provider: 'Upstox',
      configured: upstox.configured,
      tokenExpiresAt: upstox.expiresAt,
      status: !upstox.configured ? 'not_configured' : last?.status === 'ok' ? 'connected' : last?.status === 'error' ? 'error' : 'configured',
      lastSync: last && lastOk ? { at: lastOk.finishedAt, ...last } : null,
      endpoint: 'GET /v2/portfolio/long-term-holdings',
    });
  }));

  r.post('/connections/upstox/test', wrap(async (_req, res) => {
    const started = Date.now();
    try {
      const rows = await upstox.longTermHoldings();
      res.json({ ok: true, latencyMs: Date.now() - started, holdings: rows.length });
    } catch (err) {
      const kind = err instanceof UpstoxError ? err.kind : 'upstream';
      res.status(kind === 'not_configured' ? 400 : kind === 'unauthorized' ? 401 : kind === 'forbidden' ? 403 : 502).json({
        ok: false,
        latencyMs: Date.now() - started,
        error: { code: kind, message: safeMessage(err) },
      });
    }
  }));

  r.post('/sync/refresh', wrap(async (_req, res) => {
    try {
      const run = await sync.refresh();
      res.status(run.status === 'failed' ? 502 : 200).json({
        ok: run.status !== 'failed',
        sync: { id: run.id, status: run.status, error: run.error, warnings: run.warnings, finishedAt: run.finishedAt },
      });
    } catch (err) {
      if (err instanceof SyncInProgressError) {
        return res.status(409).json({ ok: false, error: { code: 'sync_in_progress', message: err.message } });
      }
      throw err;
    }
  }));

  return r;
}

function errorCode(err: unknown) {
  if (err instanceof AuthorizationRequiredError) return 'authorization_required';
  if (err instanceof NotConfiguredError) return 'not_configured';
  return 'upstream_error';
}

/** Error text that is safe to show: strips anything that looks like a bearer token. */
export function safeMessage(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err);
  return msg.replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]');
}

export function errorHandler(err: unknown, _req: Request, res: Response, _next: NextFunction) {
  const status = err instanceof AuthorizationRequiredError ? 401 : err instanceof NotConfiguredError ? 400 : 500;
  if (status === 500) logger.error('Unhandled error', { error: safeMessage(err) });
  res.status(status).json({ error: { code: errorCode(err), message: status === 500 ? 'Internal server error' : safeMessage(err) } });
}
