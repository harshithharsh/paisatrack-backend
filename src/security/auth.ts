import { createHash, randomBytes, scrypt as scryptCb, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { Router, type NextFunction, type Request, type RequestHandler, type Response } from 'express';
import { z } from 'zod';
import { logger } from '../logger.js';
import type { Repository } from '../repositories/types.js';

const scrypt = promisify(scryptCb) as (password: string, salt: Buffer, keylen: number) => Promise<Buffer>;

const ACCOUNT_KEY = 'auth:account';
const SESSIONS_KEY = 'auth:sessions';
const COOKIE = 'pt_session';
const SESSION_DAYS = 30;
const MAX_SESSIONS = 20;
const MAX_FAILURES = 5;
const LOCK_MS = 60_000;

/** The one login for this app. The password itself is never stored: only a salted scrypt hash. */
interface Account { name: string; salt: string; hash: string }
/** Signed-in browsers: a hash of each session token (never the token) and when it expires. */
interface Session { h: string; exp: number }

const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const cookieOf = (req: Request) => {
  for (const part of (req.headers.cookie ?? '').split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === COOKIE) return v.join('=');
  }
  return null;
};

type Handler = (req: Request, res: Response) => Promise<unknown>;
const wrap = (fn: Handler) => (req: Request, res: Response, next: NextFunction) => fn(req, res).catch(next);

/**
 * Login for the app. Until a login is created the app is open (so it can be set up); once one exists,
 * every /api route except /api/auth and /api/health needs a signed-in session cookie.
 */
export function createAuth(repo: Repository, now: () => number = Date.now): { router: Router; guard: RequestHandler } {
  let account: Account | null | undefined;
  let sessions: Session[] | undefined;
  let failures = 0;
  let lockedUntil = 0;

  const loadAccount = async () => {
    if (account === undefined) {
      try {
        const raw = await repo.getSecret(ACCOUNT_KEY);
        account = raw ? (JSON.parse(raw) as Account) : null;
      } catch {
        account = null;
      }
    }
    return account;
  };
  const loadSessions = async () => {
    if (!sessions) {
      try {
        sessions = JSON.parse((await repo.getSecret(SESSIONS_KEY)) ?? '[]') as Session[];
      } catch {
        sessions = [];
      }
    }
    sessions = sessions.filter((s) => s.exp > now());
    return sessions;
  };
  const signedIn = async (req: Request) => {
    const token = cookieOf(req);
    if (!token) return false;
    const h = sha(token);
    return (await loadSessions()).some((s) => s.h === h);
  };
  const setCookie = (res: Response, value: string, maxAge: number) =>
    res.setHeader('Set-Cookie', `${COOKIE}=${value}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAge}`);
  const startSession = async (res: Response) => {
    const token = randomBytes(32).toString('base64url');
    const list = [...(await loadSessions()), { h: sha(token), exp: now() + SESSION_DAYS * 86_400_000 }].slice(-MAX_SESSIONS);
    sessions = list;
    await repo.setSecret(SESSIONS_KEY, JSON.stringify(list));
    setCookie(res, token, SESSION_DAYS * 86_400);
  };
  const fail = (res: Response, status: number, code: string, message: string) => res.status(status).json({ error: { code, message } });

  const password = z.string().min(8, 'Use at least 8 characters').max(200, 'Keep the password under 200 characters');
  const r = Router();

  r.get('/me', wrap(async (req, res) => {
    const a = await loadAccount();
    res.json({ configured: !!a, authenticated: !!a && (await signedIn(req)), name: a?.name ?? null });
  }));

  // First run only: choose the name and password. Refused once a login exists.
  r.post('/setup', wrap(async (req, res) => {
    if (await loadAccount()) return fail(res, 409, 'already_set_up', 'A login already exists. Log in instead.');
    const parsed = z.object({ name: z.string().trim().min(1, 'Enter your name').max(40, 'Keep the name under 40 characters'), password }).safeParse(req.body);
    if (!parsed.success) return fail(res, 400, 'invalid', parsed.error.issues[0]?.message ?? 'Invalid input');
    const salt = randomBytes(16);
    const hash = await scrypt(parsed.data.password, salt, 64);
    account = { name: parsed.data.name, salt: salt.toString('base64'), hash: hash.toString('base64') };
    await repo.setSecret(ACCOUNT_KEY, JSON.stringify(account));
    await startSession(res);
    logger.info('login created');
    res.status(201).json({ configured: true, authenticated: true, name: account.name });
  }));

  r.post('/login', wrap(async (req, res) => {
    const a = await loadAccount();
    if (!a) return fail(res, 409, 'not_set_up', 'Create a login first.');
    if (now() < lockedUntil) return fail(res, 429, 'locked', 'Too many wrong passwords. Wait a minute and try again.');
    const given = typeof req.body?.password === 'string' ? (req.body.password as string).slice(0, 200) : '';
    const hash = await scrypt(given, Buffer.from(a.salt, 'base64'), 64);
    if (!given || !timingSafeEqual(hash, Buffer.from(a.hash, 'base64'))) {
      failures += 1;
      if (failures >= MAX_FAILURES) {
        failures = 0;
        lockedUntil = now() + LOCK_MS;
      }
      logger.warn('login failed');
      return fail(res, 401, 'wrong_password', 'That password isn’t right.');
    }
    failures = 0;
    await startSession(res);
    res.json({ configured: true, authenticated: true, name: a.name });
  }));

  r.post('/logout', wrap(async (req, res) => {
    const token = cookieOf(req);
    if (token) {
      const h = sha(token);
      sessions = (await loadSessions()).filter((s) => s.h !== h);
      await repo.setSecret(SESSIONS_KEY, JSON.stringify(sessions));
    }
    setCookie(res, '', 0);
    res.json({ configured: !!(await loadAccount()), authenticated: false, name: account?.name ?? null });
  }));

  const guard: RequestHandler = (req, res, next) => {
    if (req.path === '/health' || req.path.startsWith('/auth/')) return next();
    (async () => {
      if (!(await loadAccount()) || (await signedIn(req))) return next();
      fail(res, 401, 'unauthenticated', 'Log in to continue.');
    })().catch(next);
  };

  return { router: r, guard };
}
