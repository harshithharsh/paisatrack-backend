import { reportError } from '../monitoring.js';
import { Router, type Request, type Response, type NextFunction } from 'express';
import { missingLiveConfig, type Config } from '../config.js';
import { logger } from '../logger.js';
import { AuthorizationRequiredError, NotConfiguredError, type PortfolioSource } from '../mcp/types.js';
import { OWNER_ID, type ApplicationError, type Repository, type UserRepository } from '../repositories/types.js';
import { ownerOnly, userRoute } from '../security/session.js';
import { UpstoxError, type UpstoxClient } from '../upstox/client.js';
import { manualToLiability } from '../domain/manualLiabilities.js';
import { budgetMoney, hiddenHoldings, portfolioView, renameAssetType, setHiddenHoldings } from '../services/portfolioView.js';
import { LOAN_STATUSES, statusKey, type Liability, type LoanStatus } from '../domain/types.js';

import { countedAmount, LOAN_STATUS_KEY as STATUS_KEY, loanStatuses } from '../services/loanStatus.js';
import { editedLoan, editReport, loanEdits, loanEditSchema, saveLoanEdit } from '../services/loanEdits.js';
import { z } from 'zod';
import { SyncInProgressError, type SyncService } from '../services/syncService.js';

export interface ApiDeps {
  config: Config;
  /** Only for the health check. Routes read data through the signed-in user's repository. */
  db: Pick<Repository, 'ping'>;
  /** The INDmoney connection of one person. */
  sourceFor: (userId: number) => PortfolioSource;
  dataSource: PortfolioSource['dataSource'];
  /** Each person's own sync. */
  syncs: { for(userId: number): SyncService };
  upstox: UpstoxClient;
}

const wrap = userRoute;

const NO_DATA_OWNER = 'No data has been synced yet. Connect INDmoney and press Refresh Data.';
const NO_DATA_USER = 'Nothing here yet. Connect INDmoney in Settings and press Refresh Data, or add an investment or a debt by hand.';
const noData = (repo: UserRepository) => (repo.userId === OWNER_ID ? NO_DATA_OWNER : NO_DATA_USER);

export function apiRouter({ config, db, sourceFor, dataSource, syncs, upstox }: ApiDeps): Router {
  const r = Router();
  // Each request uses the signed-in person's own INDmoney connection and sync.
  const sourceOf = (repo: UserRepository) => sourceFor(repo.userId);
  const syncOf = (repo: UserRepository) => syncs.for(repo.userId);

  r.get('/health', (_req, res, next) => {
    db.ping().then((up) => {
      res.status(up ? 200 : 503).json({ status: up ? 'ok' : 'degraded', database: up ? 'up' : 'down', mode: config.INDMONEY_MODE });
    }).catch(next);
  });

  // Everyone connects their own INDmoney account. Upstox uses the owner's personal token, so it stays the owner's.
  r.use('/connections/upstox', ownerOnly);

  // Summary, holdings and allocation merge the latest INDmoney sync with manual investments.
  r.get('/dashboard/summary', wrap(async (_req, res, repo) => {
    const view = await portfolioView(repo, dataSource);
    // Bank and cash balances alone are enough for a net worth, even before any investment is added.
    if (!view.available && !view.summary.accounts) return res.json({ available: false, reason: noData(repo), dataSource: dataSource });
    const run = await repo.lastSuccessfulSync(dataSource);
    res.json({
      available: true,
      dataSource: dataSource,
      asOf: view.snapshot?.capturedAt ?? null,
      summary: view.summary,
      notes: run?.warnings ?? [],
    });
  }));

  r.get('/portfolio/holdings', wrap(async (_req, res, repo) => {
    const view = await portfolioView(repo, dataSource);
    if (!view.available) return res.json({ available: false, reason: noData(repo), dataSource: dataSource, holdings: [] });
    res.json({ available: true, dataSource: dataSource, asOf: view.snapshot?.capturedAt ?? null, holdings: view.holdings });
  }));

  /** Synced holdings PaisaTrack leaves out (they stay in INDmoney). Add or remove by name and account. */
  const hiddenSchema = z.object({ name: z.string().trim().min(1).max(200), broker: z.string().trim().max(120).nullable().default(null) });
  r.get('/portfolio/hidden', wrap(async (_req, res, repo) => res.json({ hidden: await hiddenHoldings(repo) })));
  r.post('/portfolio/hidden', wrap(async (req, res, repo) => {
    const parsed = hiddenSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: { code: 'invalid', message: 'Give the holding name (and its account)' } });
    const list = await hiddenHoldings(repo);
    const key = (x: { name: string; broker: string | null }) => `${x.name.toLowerCase()}|${(x.broker ?? '').toLowerCase()}`;
    if (!list.some((x) => key(x) === key(parsed.data))) list.push(parsed.data);
    await setHiddenHoldings(repo, list);
    res.json({ hidden: list });
  }));
  r.delete('/portfolio/hidden', wrap(async (req, res, repo) => {
    const parsed = hiddenSchema.safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: { code: 'invalid', message: 'Give the holding name (and its account)' } });
    const key = (x: { name: string; broker: string | null }) => `${x.name.toLowerCase()}|${(x.broker ?? '').toLowerCase()}`;
    const list = (await hiddenHoldings(repo)).filter((x) => key(x) !== key(parsed.data));
    await setHiddenHoldings(repo, list);
    res.json({ hidden: list });
  }));

  /** Renames an asset class, or merges it into another existing one. */
  r.post('/portfolio/asset-types/rename', wrap(async (req, res, repo) => {
    const parsed = z.object({ from: z.string().trim().min(1).max(60), to: z.string().trim().min(1, 'Give the class a name').max(60) }).safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: { code: 'invalid', message: parsed.error.issues[0]?.message ?? 'Give the class a name' } });
    if (parsed.data.from === parsed.data.to) return res.json({ ok: true, manual: 0 });
    res.json({ ok: true, ...(await renameAssetType(repo, parsed.data.from, parsed.data.to)) });
  }));

  r.get('/portfolio/allocation', wrap(async (_req, res, repo) => {
    const view = await portfolioView(repo, dataSource);
    if (!view.available) return res.json({ available: false, reason: noData(repo), dataSource: dataSource, allocation: [] });
    res.json({
      available: view.allocation.length > 0,
      reason: view.allocation.length ? undefined : 'No holdings with an INR current value to allocate.',
      dataSource: dataSource,
      asOf: view.snapshot?.capturedAt ?? null,
      basis: 'Share of total current value across INR holdings that report a current value.',
      allocation: view.allocation,
    });
  }));

  // INDmoney's loans, the Budget page's credit cards, and debts the user added by hand.
  r.get('/portfolio/liabilities', wrap(async (_req, res, repo) => {
    const [snap, manualRows] = await Promise.all([repo.latestSnapshot(dataSource), repo.listManualLiabilities()]);
    const [statuses, edits, money] = await Promise.all([loanStatuses(repo), loanEdits(repo), budgetMoney(repo, snap)]);
    // Your edits (loan amount, type, interest, and a synced loan's outstanding) apply before any total.
    const full = snap?.liabilities ? editReport(snap.liabilities, edits).report : null;
    // INDmoney's credit cards are left out: cards are the Budget page's own (money.cards).
    const loans = (full?.items ?? []).filter((l) => l.kind !== 'credit_card');
    const knownLoans = loans.filter((l) => l.amount !== null);
    const loansItemsTotal = knownLoans.length ? Math.round(knownLoans.reduce((a, l) => a + l.amount!, 0) * 100) / 100 : null;
    const reported = full
      ? { items: loans, loansTotal: full.loansTotal ?? loansItemsTotal, total: full.loansTotal ?? loansItemsTotal, creditCardsTotal: null, itemsTotal: loansItemsTotal }
      : null;
    const cardsTotal = Math.round(money.cards.reduce((a, c) => a + (c.amount ?? 0), 0) * 100) / 100;
    // A loan you marked Closed counts ₹0; its row keeps the amount you typed (typedAmount) for reference.
    const manual = manualRows.map((m) => {
      const counted = countedAmount(m, statuses);
      const l = editedLoan(manualToLiability({ ...m, amount: counted }), edits);
      return counted === m.amount ? l : { ...l, typedAmount: m.amount };
    });
    if (!reported && manual.length === 0 && money.cards.length === 0) {
      return res.json({
        available: false,
        reason: snap ? 'INDmoney did not return liabilities in the last sync. Press Refresh Data, or add your own.' : noData(repo),
        dataSource: dataSource,
        asOf: snap?.capturedAt ?? null,
        items: [],
      });
    }
    const add = (a: number | null | undefined, b: number) => (a == null ? (b ? b : null) : Math.round((a + b) * 100) / 100);
    const withStatus = (l: Liability) => (l.kind === 'loan' ? { ...l, status: statuses[statusKey(l)] ?? 'active', statusKey: statusKey(l) } : l);
    const sumKind = (k: string) => manual.filter((m) => m.kind === k).reduce((x, m) => x + (m.amount ?? 0), 0);
    const manualTotal = Math.round(manual.reduce((x, m) => x + (m.amount ?? 0), 0) * 100) / 100;
    const items = [...(reported?.items ?? []), ...manual, ...money.cards].map(withStatus);
    const loanAmounts = items.filter((l) => l.kind !== 'credit_card').map((l) => (l as { loanAmount?: number | null }).loanAmount);
    res.json({
      available: true,
      dataSource: dataSource,
      asOf: snap?.capturedAt ?? null,
      source: 'reported_by_indmoney',
      currency: 'INR',
      // Totals combine both sources; reported* and manual* keep them apart.
      total: add(reported?.total, manualTotal + cardsTotal),
      loansTotal: add(reported?.loansTotal, sumKind('loan')),
      creditCardsTotal: add(reported?.creditCardsTotal, sumKind('credit_card') + cardsTotal),
      otherTotal: sumKind('other') || null,
      reportedTotal: reported?.total ?? null,
      reportedItemsTotal: reported?.itemsTotal ?? null,
      manualTotal,
      // What was borrowed across the loans you entered a loan amount for (null when none has one).
      loanAmountTotal: loanAmounts.some((a) => a != null) ? Math.round(loanAmounts.reduce<number>((x, a) => x + (a ?? 0), 0) * 100) / 100 : null,
      items,
    });
  }));

  /**
   * Saves what you set on one loan: loan amount, loan type, interest % and, for a synced loan, the outstanding
   * (key from GET /portfolio/liabilities: statusKey). null clears a field; a field left out is kept.
   */
  r.put('/liabilities/edits', wrap(async (req, res, repo) => {
    const parsed = loanEditSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: { code: 'invalid', message: parsed.error.issues[0]?.message ?? 'Check the loan details' } });
    }
    const { key, ...change } = parsed.data;
    const [snap, manualRows] = await Promise.all([repo.latestSnapshot(dataSource), repo.listManualLiabilities()]);
    const loans = [
      ...(snap?.liabilities?.items ?? []).filter((l) => l.kind === 'loan'),
      ...manualRows.filter((m) => m.kind === 'loan').map(manualToLiability),
    ];
    const loan = loans.find((l) => statusKey(l) === key);
    if (!loan) return res.status(404).json({ error: { code: 'not_found', message: 'Loan not found' } });
    // Your own loan's outstanding is edited on the loan itself, so it stays in one place.
    if (loan.source === 'manual' && change.outstanding !== undefined && change.outstanding !== null) {
      return res.status(400).json({ error: { code: 'invalid', message: 'Change this loan’s outstanding in its own form.' } });
    }
    res.json({ key, ...(await saveLoanEdit(repo, key, change)) });
  }));

  /** Sets your status for one loan (key from GET /portfolio/liabilities: statusKey). */
  r.put('/liabilities/status', wrap(async (req, res, repo) => {
    const parsed = z.object({ key: z.string().min(3).max(300), status: z.enum(LOAN_STATUSES) }).safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: { code: 'invalid', message: 'Pick Active, Closing soon, Closed or Overdue' } });
    const all = await loanStatuses(repo);
    if (parsed.data.status === 'active') delete all[parsed.data.key];
    else all[parsed.data.key] = parsed.data.status;
    await repo.setSetting(STATUS_KEY, JSON.stringify(all));
    res.json({ key: parsed.data.key, status: parsed.data.status });
  }));

  r.get('/portfolio/performance', wrap(async (_req, res, repo) => {
    const points = await repo.performanceHistory(dataSource);
    res.json({
      available: points.length >= 2,
      dataSource: dataSource,
      source: 'local_sync_history',
      reason:
        points.length >= 2
          ? undefined
          : 'INDmoney MCP does not provide portfolio history. The chart builds from this app\'s own syncs and needs at least two.',
      note: 'Each point is the portfolio total captured by one Refresh, stored in Postgres. It is not INDmoney historical data.',
      points,
    });
  }));

  r.get('/connections/indmoney', wrap(async (_req, res, repo) => {
    const [authorized, latest, lastOk] = await Promise.all([
      sourceOf(repo).isAuthorized().catch(() => false),
      repo.latestSyncRun(dataSource),
      repo.lastSuccessfulSync(dataSource),
    ]);
    const method = sourceOf(repo).authMethod();
    const missingConfig = missingLiveConfig(config);
    let status: string;
    if (method === 'mock') status = 'mock';
    else if (method === 'not_configured') status = 'not_configured';
    else if (!authorized) status = 'authorization_required';
    else if (latest?.status === 'failed') status = 'error';
    else if (!latest) status = 'authorized';
    else status = 'connected';

    const tools = syncOf(repo).lastKnownTools.length ? syncOf(repo).lastKnownTools : (latest?.tools ?? []);
    res.json({
      provider: 'INDmoney MCP',
      dataSource: dataSource,
      mode: config.INDMONEY_MODE,
      serverUrl: sourceOf(repo).serverUrl,
      authMethod: method,
      scopes: config.INDMONEY_SCOPES.split(/\s+/),
      status,
      authorized,
      syncInProgress: syncOf(repo).isRunning,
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

  r.post('/connections/indmoney/test', wrap(async (_req, res, repo) => {
    const started = Date.now();
    try {
      const tools = await sourceOf(repo).listTools();
      syncOf(repo).lastKnownTools = tools;
      res.json({ ok: true, latencyMs: Date.now() - started, toolCount: tools.length, tools });
    } catch (err) {
      res.status(err instanceof AuthorizationRequiredError ? 401 : 502).json({
        ok: false,
        latencyMs: Date.now() - started,
        error: { code: errorCode(err), message: safeMessage(err) },
      });
    }
  }));

  r.post('/connections/indmoney/authorize', wrap(async (_req, res, repo) => {
    res.json(await sourceOf(repo).startAuthorization());
  }));

  r.get('/connections/indmoney/callback', wrap(async (req, res, repo) => {
    const target = new URL('/connections', config.FRONTEND_URL);
    const { code, state, error } = req.query as Record<string, string | undefined>;
    try {
      if (error) throw new Error(`INDmoney returned: ${error}`);
      if (!code) throw new Error('Missing authorization code');
      await sourceOf(repo).completeAuthorization(code, state);
      target.searchParams.set('auth', 'success');
    } catch (err) {
      logger.warn('INDmoney authorization failed', { error: safeMessage(err) });
      target.searchParams.set('auth', 'error');
      target.searchParams.set('message', safeMessage(err).slice(0, 200));
    }
    res.redirect(target.toString());
  }));

  r.post('/connections/indmoney/disconnect', wrap(async (_req, res, repo) => {
    await sourceOf(repo).disconnect();
    syncOf(repo).lastKnownTools = [];
    res.json({ ok: true });
  }));

  r.get('/connections/upstox', wrap(async (_req, res, repo) => {
    const [lastOk, snapshot] = await Promise.all([repo.lastSuccessfulSync(dataSource), repo.latestUpstoxSnapshot()]);
    const last = lastOk?.report?.upstox ?? null;
    res.json({
      provider: 'Upstox',
      configured: upstox.configured,
      tokenExpiresAt: upstox.expiresAt,
      // synced: a copy is stored and syncs use it; Upstox itself is only called by "Sync once".
      status: snapshot ? 'synced' : upstox.configured ? 'configured' : 'not_configured',
      snapshot: snapshot ? { fetchedAt: snapshot.fetchedAt, holdings: snapshot.rows.length } : null,
      lastSync: last && lastOk && last.status === 'ok' ? { at: lastOk.finishedAt, ...last } : null,
      endpoint: 'GET /v2/portfolio/long-term-holdings',
    });
  }));

  /** Fetches Upstox holdings once and stores them; then refreshes so the stored cost is applied straight away. */
  r.post('/connections/upstox/sync-once', wrap(async (_req, res, repo) => {
    let rows;
    try {
      rows = await upstox.longTermHoldings();
    } catch (err) {
      const kind = err instanceof UpstoxError ? err.kind : 'upstream';
      return res.status(kind === 'not_configured' ? 400 : kind === 'unauthorized' ? 401 : kind === 'forbidden' ? 403 : 502).json({
        ok: false, error: { code: kind, message: safeMessage(err) },
      });
    }
    const saved = await repo.saveUpstoxSnapshot(rows);
    let refreshed = false;
    try {
      refreshed = (await syncOf(repo).refresh()).status !== 'failed';
    } catch (err) {
      if (!(err instanceof SyncInProgressError)) throw err;
    }
    res.json({ ok: true, holdings: rows.length, fetchedAt: saved.fetchedAt, refreshed });
  }));

  r.post('/connections/upstox/test', wrap(async (_req, res, repo) => {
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

  r.post('/sync/refresh', wrap(async (_req, res, repo) => {
    try {
      const run = await syncOf(repo).refresh();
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

/** Error text that is safe to show or store: blanks out bearer tokens and API keys. */
export function safeMessage(err: unknown): string {
  const msg = err instanceof Error ? err.message : String(err);
  return redact(msg);
}

function redact(text: string): string {
  return text
    .replace(/Bearer\s+[A-Za-z0-9._~+/=-]+/gi, 'Bearer [REDACTED]')
    .replace(/\b(sk-[A-Za-z0-9_-]{8,}|AIza[A-Za-z0-9_-]{20,})/g, '[REDACTED KEY]')
    .replace(/([?&](?:code|state|token|access_token|refresh_token|key)=)[^&\s"']+/gi, '$1[REDACTED]');
}

/** Builds the entry stored in application_error_log for one failed request: no query string, no secrets. */
export function applicationErrorEntry(err: unknown, req: Request, status: number): ApplicationError {
  return {
    method: req.method,
    path: (req.originalUrl || req.url).split('?')[0].slice(0, 500),
    status,
    errorCode: errorCode(err),
    errorName: err instanceof Error ? err.name : null,
    message: safeMessage(err).slice(0, 2000),
    stack: err instanceof Error && err.stack ? redact(err.stack).slice(0, 8000) : null,
    userId: req.userId ?? null,
  };
}

/**
 * The API's last error handler. Errors it didn't expect (500) are logged, sent to Sentry when configured, and stored in
 * application_error_log through `record`; the browser only gets "Internal server error".
 */
export function createErrorHandler(record?: (entry: ApplicationError) => Promise<void>) {
  return (err: unknown, req: Request, res: Response, next: NextFunction) => errorHandler(err, req, res, next, record);
}

export function errorHandler(err: unknown, req: Request, res: Response, _next: NextFunction, record?: (entry: ApplicationError) => Promise<void>) {
  const status = err instanceof AuthorizationRequiredError ? 401 : err instanceof NotConfiguredError ? 400 : 500;
  if (status === 500) {
    reportError(err);
    logger.error('Unhandled error', { error: safeMessage(err), method: req.method, path: (req.originalUrl || req.url).split('?')[0] });
    // Storing it must never change the reply or crash the API.
    record?.(applicationErrorEntry(err, req, status)).catch((e) =>
      logger.warn('Could not store the error in application_error_log', { error: e instanceof Error ? e.message : String(e) }));
  }
  res.status(status).json({ error: { code: errorCode(err), message: status === 500 ? 'Internal server error' : safeMessage(err) } });
}
