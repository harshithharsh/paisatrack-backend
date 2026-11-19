import * as Sentry from '@sentry/node';

/**
 * Crash reporting with Sentry, off unless SENTRY_DSN is set. Reports carry the error and where it happened, never
 * financial data: request bodies, cookies, headers, query strings and user details are stripped before sending.
 */
let enabled = false;

export function startMonitoring(env: NodeJS.ProcessEnv = process.env) {
  const dsn = env.SENTRY_DSN?.trim();
  if (!dsn) return;
  Sentry.init({
    dsn,
    environment: env.NODE_ENV ?? 'production',
    tracesSampleRate: 0,
    beforeSend(event) {
      if (event.request) event.request = { method: event.request.method, url: event.request.url?.split('?')[0] };
      delete event.user;
      delete event.extra;
      return event;
    },
    beforeBreadcrumb: (b) => (b.category === 'http' || b.category === 'console' ? null : b),
  });
  enabled = true;
}

/** Sends an unexpected server error to Sentry (no-op when monitoring is off). */
export function reportError(err: unknown) {
  if (enabled) Sentry.captureException(err);
}
