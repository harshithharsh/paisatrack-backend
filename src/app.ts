import cors from 'cors';
import express from 'express';
import type { Config } from './config.js';
import { logger } from './logger.js';
import { IndmoneyMcpSource } from './mcp/indmoneySource.js';
import { MockSource } from './mcp/mockSource.js';
import type { PortfolioSource } from './mcp/types.js';
import { OWNER_ID, type Repository } from './repositories/types.js';
import { apiRouter, createErrorHandler } from './routes/api.js';
import { goalsRouter } from './routes/goals.js';
import { accountRouter } from './routes/account.js';
import { legalRouter } from './routes/legal.js';
import { UpstoxClient } from './upstox/client.js';
import { manualInvestmentsRouter } from './routes/manualInvestments.js';
import { manualLiabilitiesRouter } from './routes/manualLiabilities.js';
import { recurringRouter } from './routes/recurring.js';
import { strengthRouter } from './routes/strength.js';
import { rewardsRouter } from './routes/rewards.js';
import { budgetRouter } from './routes/budget.js';
import { assistantRouter } from './routes/assistant.js';
import { settingsRouter } from './routes/settings.js';
import type { CreateMessage } from './services/assistant.js';
import { createFxService, type FxService } from './services/fx.js';
import { createPriceService, type PriceService } from './services/prices.js';
import { pricesRouter } from './routes/prices.js';
import { createAuth } from './security/auth.js';
import { createGoogleVerifier, type GoogleVerifier } from './security/google.js';
import { alertsRouter, gmailCallbackRouter } from './routes/alerts.js';
import { hostCheck } from './security/hostCheck.js';
import { SecretBox } from './security/crypto.js';
import { SyncRegistry, SyncService } from './services/syncService.js';

/** Gives the INDmoney connection of one person. */
export type SourceFor = (userId: number) => PortfolioSource;

/**
 * Everyone connects their own INDmoney account: each person's connection reads and writes only their own sign-in.
 * The owner's connection may also use INDMONEY_ACCESS_TOKEN, which is the owner's personal token.
 */
export function createSource(config: Config, repo: Repository): SourceFor {
  if (config.INDMONEY_MODE === 'mock') {
    const mock = new MockSource();
    return () => mock;
  }
  return (userId) => new IndmoneyMcpSource(config, repo, repo.forUser(userId), { useAccessToken: userId === OWNER_ID });
}

export function createApp(
  config: Config,
  repo: Repository,
  /** One source for everybody (the tests' fakes), or the INDmoney connection of each person (the default). */
  source: PortfolioSource | SourceFor = createSource(config, repo),
  options: {
    today?: () => string; upstox?: UpstoxClient; fx?: FxService;
    /** Claude client for the assistant (tests pass a fake). */
    assistantClient?: (apiKey: string) => CreateMessage;
    /** fetch used for Google's Gemini API (tests pass a fake). */
    geminiFetch?: typeof fetch;
    env?: NodeJS.ProcessEnv;
    /** Checks Google ID tokens (tests pass one with their own keys). Default: Google's keys, when GOOGLE_CLIENT_IDS is set. */
    googleVerifier?: GoogleVerifier;
    /** Market prices for linked hand-added investments (tests pass a fake). */
    prices?: PriceService;
    /** fetch used for Google's sign-in and Gmail APIs when reading bank alerts (tests pass a fake). */
    gmailFetch?: typeof fetch;
  } = {},
) {
  const upstox = options.upstox ?? new UpstoxClient(config.UPSTOX_ANALYTICS_TOKEN, config.UPSTOX_API_BASE);
  const sourceFor: SourceFor = typeof source === 'function' ? source : () => source;
  const dataSource = sourceFor(OWNER_ID).dataSource;
  // Each person's sync uses their own INDmoney connection and writes only to their own data. Upstox stays the owner's.
  const syncs = new SyncRegistry((userId) => new SyncService(sourceFor(userId), repo.forUser(userId), {
    defaultCurrency: config.DEFAULT_CURRENCY,
    storeRawPayloads: config.STORE_RAW_PAYLOADS,
    upstox: userId === OWNER_ID ? upstox : undefined,
  }));
  const app = express();
  app.disable('x-powered-by');
  // Take the visitor's address from X-Forwarded-For, believing only the proxies TRUST_PROXY names, so sign-in
  // lockouts apply per person, not to everyone at once. The default trusts a proxy on this machine only (nginx in
  // production, the phone dev proxy here): a client elsewhere can't fake its address with that header.
  app.set('trust proxy', config.TRUST_PROXY);
  // To find the right TRUST_PROXY behind a host's proxies: with LOG_LEVEL=debug, call /api/health from outside with
  // no X-Forwarded-For of your own. The count logged is the number of proxies in front of the API.
  app.use('/api/health', (req, _res, next) => {
    const forwarded = String(req.headers['x-forwarded-for'] ?? '').split(',').filter((a) => a.trim()).length;
    logger.debug('Health check: proxies in front of the API', { forwardedAddresses: forwarded, trustProxy: config.TRUST_PROXY });
    next();
  });
  // Basic hardening headers on every response (no sniffing, no framing, no referrer leaks; HTTPS-only once hosted).
  app.use((_req, res, next) => {
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.setHeader('X-Frame-Options', 'DENY');
    res.setHeader('Referrer-Policy', 'no-referrer');
    res.setHeader('Permissions-Policy', 'camera=(), microphone=(), geolocation=()');
    if (config.FRONTEND_URL?.startsWith('https://')) res.setHeader('Strict-Transport-Security', 'max-age=31536000; includeSubDomains');
    next();
  });
  // Only requests addressed to this computer (blocks DNS-rebinding from other web pages).
  app.use(hostCheck([config.FRONTEND_URL, config.BACKEND_URL]));
  // Only the web app's own address may call the API from a browser, with its session cookie: when the web app and the
  // API are on separate subdomains (paisatrack.example.com → api.example.com), the browser needs both settings.
  app.use(cors({ origin: config.FRONTEND_URL.replace(/\/+$/, ''), credentials: true }));
  // A long chat carries its whole history (with Claude's thinking blocks) on every message.
  // Chat messages can carry attached files (up to 8 MB, which is about 11 MB once encoded).
  app.use('/api/assistant', express.json({ limit: '14mb' }));
  app.use(express.json({ limit: '100kb' }));
  // Everything below needs a signed-in session (cookie); the guard hands each request that user's own repository,
  // which is the only way the routes reach data. Before the first account exists the app is open so it can be set up.
  const googleClientIds = (config.GOOGLE_CLIENT_IDS ?? '').split(',').map((s) => s.trim()).filter(Boolean);
  const googleVerifier = options.googleVerifier ?? (googleClientIds.length ? createGoogleVerifier(googleClientIds) : undefined);
  const auth = createAuth(repo, { inviteCode: config.INVITE_CODE, openSignup: config.OPEN_SIGNUP, ownerEmail: config.OWNER_EMAIL, googleVerifier, secureCookie: config.FRONTEND_URL.startsWith('https://'), idleMinutes: config.SESSION_IDLE_MINUTES });
  app.use('/api/auth', auth.router);
  // Public pages (no sign-in): the privacy policy and support page, linked from the app and the store listing.
  app.use('/api/legal', legalRouter(options.env));
  // Saved AI keys are encrypted with the same key as the INDmoney tokens, when one is configured.
  let box: SecretBox | undefined;
  try {
    box = config.TOKEN_ENCRYPTION_KEY ? new SecretBox(config.TOKEN_ENCRYPTION_KEY) : undefined;
  } catch {
    box = undefined;
  }
  // Google sends you back here from the Gmail consent page, in a browser with no PaisaTrack sign-in.
  app.use('/api/alerts/gmail/callback', gmailCallbackRouter({ config, repo, box, fetchFn: options.gmailFetch }));
  app.use('/api', auth.guard);
  // INDmoney access is read-only: there are no trade, order or transfer routes.
  // The only writes are to this app's own tables (goals, manual investments, manual liabilities, budget, settings).
  // The assistant sends budget data to Anthropic's API only when you have added your own API key in Settings.
  const prices = options.prices ?? createPriceService();
  app.use('/api/investments/manual', manualInvestmentsRouter(prices));
  app.use('/api/prices', pricesRouter(prices));
  app.use('/api/liabilities/manual', manualLiabilitiesRouter());
  app.use('/api/rewards', rewardsRouter(options.today));
  app.use('/api/recurring', recurringRouter(options.today));
  app.use('/api/alerts', alertsRouter({ config, box, fetchFn: options.gmailFetch, today: options.today }));
  const fx = options.fx ?? createFxService();
  const budget = budgetRouter({ dataSource: dataSource, fx });
  app.use('/api/budget', budget);
  app.use('/api/strength', strengthRouter({ dataSource: dataSource, fx, today: options.today }));
  const goals = goalsRouter({ dataSource: dataSource, today: options.today });
  app.use('/api/settings', settingsRouter(options.env, options.geminiFetch, box, repo.forUser(OWNER_ID)));
  app.use('/api/assistant', assistantRouter({ budget, dataSource: dataSource, createClient: options.assistantClient, geminiFetch: options.geminiFetch, env: options.env, box, owner: repo.forUser(OWNER_ID), goals: goals.writer, prices }));
  app.use('/api/goals', goals);
  app.use('/api/account', accountRouter());
  app.use('/api', apiRouter({ config, db: repo, sourceFor, dataSource, syncs, upstox }));
  app.use('/api', (_req, res) => res.status(404).json({ error: { code: 'not_found', message: 'Not found' } }));
  // Unexpected (500) errors are also stored in application_error_log, without secrets.
  app.use(createErrorHandler((entry) => repo.recordApplicationError(entry)));
  return { app, syncs, sourceFor, dataSource, prices };
}
