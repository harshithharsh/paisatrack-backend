import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { startAutoRefresh } from '../src/services/autoRefresh.js';

describe('startAutoRefresh', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  const H = 60 * 60 * 1000;
  const setup = (lastAt: string | null, opts: { running?: boolean; fails?: boolean } = {}) => {
    let t = Date.parse('2026-11-08T12:00:00Z');
    const sync = {
      isRunning: opts.running ?? false,
      refresh: vi.fn(async () => {
        if (opts.fails) throw new Error('offline');
        lastAt = new Date(t).toISOString();
        return { status: 'success' } as never;
      }),
    };
    const repo = { lastSuccessfulSync: vi.fn(async () => (lastAt ? ({ finishedAt: lastAt, startedAt: lastAt } as never) : null)) };
    const stop = startAutoRefresh({ sync, repo, dataSource: 'indmoney', everyHours: 24, checkMs: H, now: () => t });
    return { sync, stop, advance: async (ms: number) => { t += ms; await vi.advanceTimersByTimeAsync(ms); } };
  };

  it('waits while the last sync is recent, then refreshes once it is a day old', async () => {
    const { sync, stop, advance } = setup('2026-11-08T06:00:00Z');
    await advance(H);
    expect(sync.refresh).not.toHaveBeenCalled();
    await advance(18 * H);
    expect(sync.refresh).toHaveBeenCalledTimes(1);
    await advance(3 * H);
    expect(sync.refresh).toHaveBeenCalledTimes(1);
    stop();
  });

  it('refreshes soon after start when there has never been a sync', async () => {
    const { sync, stop, advance } = setup(null);
    await advance(61 * 1000);
    expect(sync.refresh).toHaveBeenCalledTimes(1);
    stop();
  });

  it('skips while a sync is already running, and keeps trying after a failure', async () => {
    const running = setup(null, { running: true });
    await running.advance(2 * H);
    expect(running.sync.refresh).not.toHaveBeenCalled();
    running.stop();

    const failing = setup(null, { fails: true });
    await failing.advance(2 * H);
    expect(failing.sync.refresh.mock.calls.length).toBeGreaterThanOrEqual(2);
    failing.stop();
  });

  it('is off when the interval is 0', async () => {
    const sync = { isRunning: false, refresh: vi.fn() };
    const stop = startAutoRefresh({ sync, repo: { lastSuccessfulSync: vi.fn() }, dataSource: 'indmoney', everyHours: 0 });
    await vi.advanceTimersByTimeAsync(48 * H);
    expect(sync.refresh).not.toHaveBeenCalled();
    stop();
  });
});
