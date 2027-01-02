/**
 * Gmail, read-only: PaisaTrack asks Google for the gmail.readonly scope and only ever searches for mail from the
 * bank, card and UPI senders in bankAlerts.ts. It never sends, deletes, labels or changes mail.
 */

type Fetch = typeof fetch;

export const GMAIL_SCOPE = 'https://www.googleapis.com/auth/gmail.readonly';
const AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const REVOKE_URL = 'https://oauth2.googleapis.com/revoke';
const API = 'https://gmail.googleapis.com/gmail/v1/users/me';

export class GmailError extends Error {
  constructor(message: string, readonly status: number, readonly revoked = false) {
    super(message);
  }
}

export interface GmailApp {
  clientId: string;
  clientSecret: string;
  /** Where Google sends you back: this server's /api/alerts/gmail/callback. */
  redirectUri: string;
}

export interface GmailMessage {
  id: string;
  from: string;
  subject: string;
  /** When Gmail received it (ISO). */
  receivedAt: string;
  /** Plain text of the message (HTML turned into text by the caller). */
  text: string;
  html: boolean;
}

/** Google's consent page for read-only Gmail access. `state` ties the answer to the person who asked. */
export function consentUrl(app: GmailApp, state: string, loginHint?: string): string {
  const q = new URLSearchParams({
    client_id: app.clientId,
    redirect_uri: app.redirectUri,
    response_type: 'code',
    scope: `${GMAIL_SCOPE} email`,
    access_type: 'offline',
    prompt: 'consent',
    include_granted_scopes: 'false',
    state,
  });
  if (loginHint) q.set('login_hint', loginHint);
  return `${AUTH_URL}?${q}`;
}

async function tokenCall(fetchFn: Fetch, body: Record<string, string>) {
  const res = await fetchFn(TOKEN_URL, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(body) });
  const json = (await res.json().catch(() => ({}))) as { access_token?: string; refresh_token?: string; scope?: string; error?: string };
  if (!res.ok || !json.access_token) {
    // invalid_grant = you removed PaisaTrack's access in your Google account, or the token expired.
    throw new GmailError(`Google refused the token request (${json.error ?? res.status})`, res.status, json.error === 'invalid_grant');
  }
  return json;
}

/** Trades the one-time code from the consent page for a refresh token (kept, encrypted) and the Gmail address. */
export async function exchangeCode(fetchFn: Fetch, app: GmailApp, code: string): Promise<{ refreshToken: string; email: string }> {
  const t = await tokenCall(fetchFn, { code, client_id: app.clientId, client_secret: app.clientSecret, redirect_uri: app.redirectUri, grant_type: 'authorization_code' });
  if (!t.refresh_token) throw new GmailError('Google gave no refresh token', 400);
  if (!(t.scope ?? '').split(' ').includes(GMAIL_SCOPE)) throw new GmailError('Gmail access wasn’t allowed', 403);
  const profile = await api<{ emailAddress: string }>(fetchFn, t.access_token!, '/profile');
  return { refreshToken: t.refresh_token, email: profile.emailAddress };
}

export async function accessToken(fetchFn: Fetch, app: GmailApp, refreshToken: string): Promise<string> {
  const t = await tokenCall(fetchFn, { refresh_token: refreshToken, client_id: app.clientId, client_secret: app.clientSecret, grant_type: 'refresh_token' });
  return t.access_token!;
}

/** Tells Google to drop PaisaTrack's access. Best effort: disconnecting here works even if Google can't be reached. */
export async function revoke(fetchFn: Fetch, token: string): Promise<void> {
  try {
    await fetchFn(REVOKE_URL, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams({ token }) });
  } catch {
    // Ignored: the token is deleted here either way.
  }
}

async function api<T>(fetchFn: Fetch, token: string, path: string): Promise<T> {
  const res = await fetchFn(`${API}${path}`, { headers: { Authorization: `Bearer ${token}` } });
  if (!res.ok) throw new GmailError(`Gmail answered ${res.status}`, res.status, res.status === 401);
  return (await res.json()) as T;
}

/** Ids of messages matching a Gmail search, newest first, at most `max`. */
export async function searchMessages(fetchFn: Fetch, token: string, q: string, max = 100): Promise<string[]> {
  const ids: string[] = [];
  let page: string | undefined;
  do {
    const params = new URLSearchParams({ q, maxResults: String(Math.min(100, max - ids.length)) });
    if (page) params.set('pageToken', page);
    const r = await api<{ messages?: { id: string }[]; nextPageToken?: string }>(fetchFn, token, `/messages?${params}`);
    ids.push(...(r.messages ?? []).map((m) => m.id));
    page = r.nextPageToken;
  } while (page && ids.length < max);
  return ids;
}

interface Part { mimeType?: string; body?: { data?: string }; parts?: Part[]; headers?: { name: string; value: string }[] }

const decode = (data: string) => Buffer.from(data.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8');

/** The message's plain-text part, else its HTML part. */
function bodyOf(part: Part): { text: string; html: boolean } | null {
  const walk = (p: Part, type: string): string | null => {
    if (p.mimeType === type && p.body?.data) return decode(p.body.data);
    for (const c of p.parts ?? []) {
      const hit = walk(c, type);
      if (hit) return hit;
    }
    return null;
  };
  const plain = walk(part, 'text/plain');
  if (plain) return { text: plain, html: false };
  const html = walk(part, 'text/html');
  return html ? { text: html, html: true } : null;
}

export async function getMessage(fetchFn: Fetch, token: string, id: string): Promise<GmailMessage | null> {
  const m = await api<{ id: string; internalDate?: string; payload?: Part }>(fetchFn, token, `/messages/${encodeURIComponent(id)}?format=full`);
  const headers = m.payload?.headers ?? [];
  const header = (n: string) => headers.find((h) => h.name.toLowerCase() === n)?.value ?? '';
  const body = m.payload ? bodyOf(m.payload) : null;
  if (!body) return null;
  const at = Number(m.internalDate);
  return { id: m.id, from: header('from'), subject: header('subject'), receivedAt: new Date(Number.isFinite(at) ? at : Date.now()).toISOString(), ...body };
}
