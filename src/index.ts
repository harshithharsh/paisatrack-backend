import { createApp } from './app.js';
import { startMonitoring } from './monitoring.js';
import { loadConfig, missingLiveConfig } from './config.js';
import { createPool, migrate } from './db/pool.js';
import { logger, setLogLevel } from './logger.js';
import { PgRepository } from './repositories/pgRepository.js';
import { OWNER_ID } from './repositories/types.js';
import { startAutoRefreshForAll } from './services/autoRefresh.js';
import { startPriceRefresher } from './services/livePrices.js';

/**
 * Starts the API. Kept in a function, with no top-level await, so the entry file also loads where a host's launcher
 * require()s it (Hostinger's Node.js hosting does): Node can require() an ES module only if it doesn't await at the top.
 */
async function main() {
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
  const { app, syncs, dataSource, prices } = createApp(config, repo);
  app.listen(config.PORT, config.HOST, () => {
    logger.info(`API listening on http://${config.HOST}:${config.PORT}`, { mode: config.INDMONEY_MODE });
    if (!['127.0.0.1', 'localhost', '::1'].includes(config.HOST)) logger.warn(`HOST=${config.HOST}: the API is reachable from other devices on this network.`);
    if (config.INDMONEY_MODE === 'mock') logger.warn('INDMONEY_MODE=mock: serving labelled MOCK data, not INDmoney.');
    for (const m of missingLiveConfig(config)) logger.warn(`Missing configuration: ${m}`);
    if (config.OPEN_SIGNUP) logger.info('OPEN_SIGNUP=true: anyone can create an account.');
    else if (!config.INVITE_CODE) logger.info('INVITE_CODE is not set: sign-up is closed.');
    // The owner (as before) and everyone else who is signed in to INDmoney, each into their own data.
    startAutoRefreshForAll({
      users: async () => [...new Set([OWNER_ID, ...(await repo.usersWithIndmoneySignIn())])],
      syncFor: (id) => syncs.for(id),
      repoFor: (id) => repo.forUser(id),
      dataSource,
      everyHours: config.AUTO_REFRESH_HOURS,
    });
    // Hand-added investments linked to a market price keep their value current (no-op when none are linked).
    startPriceRefresher({ repo, prices });
  });
}

main().catch((err) => {
  // Anything start-up didn't handle itself (a bad setting, a failed import) stops the process with a clear log line.
  logger.error('The API could not start', { error: err instanceof Error ? (err.stack ?? err.message) : String(err) });
  process.exit(1);
});
