import type { NextFunction, Request, Response } from 'express';

/** The host name of a Host header: "localhost:4100" → "localhost", "[::1]:4100" → "::1". */
export function hostnameOf(host: string | undefined): string | null {
  if (!host) return null;
  const v = host.trim().toLowerCase();
  if (v.startsWith('[')) return v.slice(1, v.indexOf(']'));
  return v.split(':')[0] || null;
}

/**
 * Answers only requests addressed to this computer (or the configured app URLs). Stops DNS-rebinding: a web page
 * on some other domain that points its name at 127.0.0.1 still sends its own name in Host, so it is refused.
 */
export function hostCheck(allowedUrls: string[]) {
  const allowed = new Set(['localhost', '127.0.0.1', '::1']);
  for (const u of allowedUrls) {
    try {
      allowed.add(new URL(u).hostname.replace(/^\[|\]$/g, '').toLowerCase());
    } catch {
      /* not a URL: ignore */
    }
  }
  return (req: Request, res: Response, next: NextFunction) => {
    const name = hostnameOf(req.headers.host);
    if (name && allowed.has(name)) return next();
    res.status(421).json({ error: { code: 'host_not_allowed', message: 'This API only answers requests addressed to localhost.' } });
  };
}
