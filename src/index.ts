import { createApp } from './app.js';
import { startMonitoring } from './monitoring.js';
import { loadConfig, missingLiveConfig } from './config.js';
import { createPool, migrate } from './db/pool.js';
import { logger, setLogLevel } from './logger.js';
import { PgRepository } from './repositories/pgRepository.js';
import { OWNER_ID } from './repositories/types.js';
import { startAutoRefresh } from './services/autoRefresh.js';
import { startPriceRefresher } from './services/livePrices.js';

const config = loadConfig();
setLogLevel(config.LOG_LEVEL);
startMonitoring();

const pool = createPool(config.DATABASE_URL);
try {
  await migrate(pool);
} catch (err) {
  logger.error('Could not reach PostgreSQL. Is it running and does DATABASE_URL point at it?', {
    error: err instanceof Error ? err.message : String(err),
  });
  process.exit(1);
}

const repo = new PgRepository(pool);
const { app, sync, source, prices } = createApp(config, repo);
app.listen(config.PORT, config.HOST, () => {
  logger.info(`API listening on http://${config.HOST}:${config.PORT}`, { mode: config.INDMONEY_MODE });
  if (!['127.0.0.1', 'localhost', '::1'].includes(config.HOST)) logger.warn(`HOST=${config.HOST}: the API is reachable from other devices on this network.`);
  if (config.INDMONEY_MODE === 'mock') logger.warn('INDMONEY_MODE=mock: serving labelled MOCK data, not INDmoney.');
  for (const m of missingLiveConfig(config)) logger.warn(`Missing configuration: ${m}`);
  if (config.OPEN_SIGNUP) logger.info('OPEN_SIGNUP=true: anyone can create an account.');
  else if (!config.INVITE_CODE) logger.info('INVITE_CODE is not set: sign-up is closed.');
  startAutoRefresh({ sync, repo: repo.forUser(OWNER_ID), dataSource: source.dataSource, everyHours: config.AUTO_REFRESH_HOURS });
  // Hand-added investments linked to a market price keep their value current (no-op when none are linked).
  startPriceRefresher({ repo, prices });
});
