import { loadConfig } from '../config.js';
import { createPool, migrate } from './pool.js';

const pool = createPool(loadConfig().DATABASE_URL);
migrate(pool)
  .then(() => console.log('Database schema is up to date.'))
  .catch((err) => {
    console.error('Migration failed:', err.message);
    process.exitCode = 1;
  })
  .finally(() => pool.end());
