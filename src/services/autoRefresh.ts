import type { DataSource } from '../domain/types.js';
import { logger } from '../logger.js';
import type { UserRepository } from '../repositories/types.js';
import type { SyncService } from './syncService.js';

/**
 * One person's version (kept for the tests): refreshes the portfolio once the last successful sync is older than `everyHours`, checking every
 * `checkMs` while the server runs. This keeps one history point per day for the value-over-time chart
 * even when nobody clicks Refresh. Returns a function that stops it.
 */
export function startAutoRefresh({ sync, repo, dataSource, everyHours, checkMs = 60 * 60 * 1000, now = Date.now }: {
  sync: Pick<SyncService, 'refresh' | 'isRunning'>;
  repo: Pick<UserRepository, 'lastSuccessfulSync'>;
  dataSource: DataSource;
  everyHours: number;
  checkMs?: number;
  now?: () => number;
}): () => void {
  return startAutoRefreshForAll({ users: async () => [0], syncFor: () => sync, repoFor: () => repo, dataSource, everyHours, checkMs, now });
}

/**
 * The same, for everyone: at each check, each person `users()` lists (the owner and everyone signed in to INDmoney)
 * is refreshed in turn, one after another, when their own last successful sync is older than `everyHours`. One
 * person's failure doesn't stop the others; it is retried at the next check.
 */
export function startAutoRefreshForAll({ users, syncFor, repoFor, dataSource, everyHours, checkMs = 60 * 60 * 1000, now = Date.now }: {
  users: () => Promise<number[]>;
  syncFor: (userId: number) => Pick<SyncService, 'refresh' | 'isRunning'>;
  repoFor: (userId: number) => Pick<UserRepository, 'lastSuccessfulSync'>;
  dataSource: DataSource;
  everyHours: number;
  checkMs?: number;
  now?: () => number;
}): () => void {
  if (!(everyHours > 0)) return () => {};
  let checking = false;
  const checkOne = async (userId: number) => {
    const sync = syncFor(userId);
    if (sync.isRunning) return;
    try {
      const last = await repoFor(userId).lastSuccessfulSync(dataSource);
      const at = last?.finishedAt ?? last?.startedAt;
      if (at && now() - Date.parse(at) < everyHours * 60 * 60 * 1000) return;
      logger.info('Automatic refresh: last successful sync is older than the interval', { userId, everyHours, lastSync: at ?? null });
      const run = await sync.refresh();
      logger.info('Automatic refresh finished', { userId, status: run.status });
    } catch (err) {
      // A failed automatic refresh is retried at the next check; nothing else depends on it.
      logger.warn('Automatic refresh failed', { userId, error: err instanceof Error ? err.message : String(err) });
    }
  };
  const check = async () => {
    if (checking) return;
    checking = true;
    try {
      // One after another: INDmoney rate-limits each tool per minute.
      for (const id of await users()) await checkOne(id);
    } catch (err) {
      logger.warn('Automatic refresh failed', { error: err instanceof Error ? err.message : String(err) });
    } finally {
      checking = false;
    }
  };
  const first = setTimeout(check, 60 * 1000);
  const timer = setInterval(check, checkMs);
  return () => {
    clearTimeout(first);
    clearInterval(timer);
  };
}
