import cors from 'cors';
import express from 'express';
import type { Config } from './config.js';
import { IndmoneyMcpSource } from './mcp/indmoneySource.js';
import { MockSource } from './mcp/mockSource.js';
import type { PortfolioSource } from './mcp/types.js';
import type { Repository } from './repositories/types.js';
import { apiRouter, errorHandler } from './routes/api.js';
import { goalsRouter } from './routes/goals.js';
import { UpstoxClient } from './upstox/client.js';
import { manualInvestmentsRouter } from './routes/manualInvestments.js';
import { manualLiabilitiesRouter } from './routes/manualLiabilities.js';
import { SyncService } from './services/syncService.js';

export function createSource(config: Config, repo: Repository): PortfolioSource {
  return config.INDMONEY_MODE === 'mock' ? new MockSource() : new IndmoneyMcpSource(config, repo);
}

export function createApp(
  config: Config,
  repo: Repository,
  source: PortfolioSource = createSource(config, repo),
  options: { today?: () => string; upstox?: UpstoxClient } = {},
) {
  const upstox = options.upstox ?? new UpstoxClient(config.UPSTOX_ANALYTICS_TOKEN, config.UPSTOX_API_BASE);
  const sync = new SyncService(source, repo, {
    defaultCurrency: config.DEFAULT_CURRENCY,
    storeRawPayloads: config.STORE_RAW_PAYLOADS,
    upstox,
  });
  const app = express();
  app.disable('x-powered-by');
  app.use(cors({ origin: config.FRONTEND_URL }));
  app.use(express.json({ limit: '100kb' }));
  // INDmoney access is read-only: there are no trade, order or transfer routes.
  // The only writes are to this app's own tables (goals, manual investments, manual liabilities).
  app.use('/api/investments/manual', manualInvestmentsRouter(repo));
  app.use('/api/liabilities/manual', manualLiabilitiesRouter(repo));
  app.use('/api/goals', goalsRouter({ repo, dataSource: source.dataSource, today: options.today }));
  app.use('/api', apiRouter({ config, repo, source, sync, upstox }));
  app.use('/api', (_req, res) => res.status(404).json({ error: { code: 'not_found', message: 'Not found' } }));
  app.use(errorHandler);
  return { app, sync };
}
