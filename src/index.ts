import { createApp } from './app.js';
import { loadConfig, missingLiveConfig } from './config.js';
import { createPool, migrate } from './db/pool.js';
import { logger, setLogLevel } from './logger.js';
import { PgRepository } from './repositories/pgRepository.js';

const config = loadConfig();
setLogLevel(config.LOG_LEVEL);

const pool = createPool(config.DATABASE_URL);
try {
  await migrate(pool);
} catch (err) {
  logger.error('Could not reach PostgreSQL. Is it running and does DATABASE_URL point at it?', {
    error: err instanceof Error ? err.message : String(err),
  });
  process.exit(1);
}

const { app } = createApp(config, new PgRepository(pool));
app.listen(config.PORT, () => {
  logger.info(`API listening on http://localhost:${config.PORT}`, { mode: config.INDMONEY_MODE });
  if (config.INDMONEY_MODE === 'mock') logger.warn('INDMONEY_MODE=mock: serving labelled MOCK data, not INDmoney.');
  for (const m of missingLiveConfig(config)) logger.warn(`Missing configuration: ${m}`);
});
