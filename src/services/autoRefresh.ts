import type { DataSource } from '../domain/types.js';
import { logger } from '../logger.js';
import type { UserRepository } from '../repositories/types.js';
import type { SyncService } from './syncService.js';

/**
 * Refreshes the portfolio once the last successful sync is older than `everyHours`, checking every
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
  if (!(everyHours > 0)) return () => {};
  const check = async () => {
    if (sync.isRunning) return;
    try {
      const last = await repo.lastSuccessfulSync(dataSource);
      const at = last?.finishedAt ?? last?.startedAt;
      if (at && now() - Date.parse(at) < everyHours * 60 * 60 * 1000) return;
      logger.info('Automatic refresh: last successful sync is older than the interval', { everyHours, lastSync: at ?? null });
      const run = await sync.refresh();
      logger.info('Automatic refresh finished', { status: run.status });
    } catch (err) {
      // A failed automatic refresh is retried at the next check; nothing else depends on it.
      logger.warn('Automatic refresh failed', { error: err instanceof Error ? err.message : String(err) });
    }
  };
  const first = setTimeout(check, 60 * 1000);
  const timer = setInterval(check, checkMs);
  return () => {
    clearTimeout(first);
    clearInterval(timer);
  };
}
