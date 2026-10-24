import { Agent, fetch as undiciFetch } from 'undici';
import { logger } from '../logger.js';

/**
 * Upstox checks the request's source IP against the static IP you whitelisted. api.upstox.com also
 * has IPv6 addresses and Node prefers IPv6, which would arrive from a different (non-whitelisted)
 * address, so Upstox requests always go over IPv4.
 */
const ipv4Only = new Agent({ connect: { family: 4 } as unknown as Agent.Options['connect'] });

/** One row of GET /v2/portfolio/long-term-holdings (fields as documented by Upstox). */
export interface UpstoxHolding {
  isin?: string;
  company_name?: string;
  trading_symbol?: string;
  tradingsymbol?: string;
  exchange?: string;
  quantity?: number;
  t1_quantity?: number;
  average_price?: number;
  last_price?: number;
  close_price?: number;
  pnl?: number;
  day_change?: number;
  day_change_percentage?: number;
}

export type UpstoxErrorKind = 'not_configured' | 'unauthorized' | 'forbidden' | 'upstream';

export class UpstoxError extends Error {
  constructor(readonly kind: UpstoxErrorKind, message: string) {
    super(message);
  }
}

/** Read the expiry from the token's JWT payload, for display only. The signature is not checked here. */
export function tokenExpiry(token: string | undefined): string | null {
  const part = token?.split('.')[1];
  if (!part) return null;
  try {
    const payload = JSON.parse(Buffer.from(part, 'base64url').toString('utf8')) as { exp?: number };
    return typeof payload.exp === 'number' ? new Date(payload.exp * 1000).toISOString() : null;
  } catch {
    return null;
  }
}

type FetchLike = typeof fetch;

/**
 * Read-only Upstox client. It only ever issues GET requests to the portfolio holdings endpoint; there
 * is no order, GTT or funds-transfer code. The token is sent in the Authorization header and never logged.
 */
export class UpstoxClient {
  constructor(
    private readonly token: string | undefined,
    private readonly base = 'https://api.upstox.com',
    private readonly fetchFn: FetchLike = undiciFetch as unknown as FetchLike,
  ) {}

  get configured() {
    return Boolean(this.token);
  }

  get expiresAt() {
    return tokenExpiry(this.token);
  }

  async longTermHoldings(): Promise<UpstoxHolding[]> {
    if (!this.token) {
      throw new UpstoxError('not_configured', 'UPSTOX_ANALYTICS_TOKEN is not set in backend/.env.');
    }
    let res: Response;
    try {
      res = await this.fetchFn(new URL('/v2/portfolio/long-term-holdings', this.base), {
        method: 'GET',
        headers: { Accept: 'application/json', Authorization: `Bearer ${this.token}` },
        signal: AbortSignal.timeout(20_000),
        // undici option; Node's fetch accepts it even though the DOM RequestInit type doesn't list it.
        ...({ dispatcher: ipv4Only } as object),
      });
    } catch (err) {
      throw new UpstoxError('upstream', `Could not reach Upstox: ${err instanceof Error ? err.message : String(err)}`);
    }
    const body = (await res.json().catch(() => null)) as
      | { status?: string; data?: UpstoxHolding[]; errors?: { errorCode?: string; message?: string }[] }
      | null;
    const upstreamMsg = body?.errors?.map((e) => [e.errorCode, e.message].filter(Boolean).join(': ')).join('; ');

    // UDAPI1221: "permitted only when requested from the static IP configured in your account".
    // Upstox sends it with HTTP 401, but it is an IP problem, not a token problem.
    const ipBlocked = body?.errors?.some((e) => e.errorCode === 'UDAPI1221' || /static ip/i.test(e.message ?? ''));
    if (ipBlocked) {
      throw new UpstoxError(
        'forbidden',
        `Upstox only accepts portfolio requests from the static IP whitelisted in your Upstox developer console, and this request came from a different IP. ${upstreamMsg ?? ''}`.trim(),
      );
    }
    if (res.status === 401) {
      throw new UpstoxError('unauthorized', `Upstox rejected the analytics token (401). It may be revoked or expired. ${upstreamMsg ?? ''}`.trim());
    }
    if (res.status === 403) {
      throw new UpstoxError(
        'forbidden',
        `Upstox refused the request (403). Portfolio calls with an analytics token only work from the static IP whitelisted in the Upstox developer console. ${upstreamMsg ?? ''}`.trim(),
      );
    }
    if (!res.ok || body?.status !== 'success' || !Array.isArray(body.data)) {
      throw new UpstoxError('upstream', `Upstox returned ${res.status}${upstreamMsg ? `: ${upstreamMsg}` : ''}`);
    }
    logger.info('Upstox holdings fetched', { count: body.data.length });
    return body.data;
  }
}
