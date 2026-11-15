import { createHash, randomBytes, scrypt as scryptCb, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { Router, type NextFunction, type Request, type RequestHandler, type Response } from 'express';
import { z } from 'zod';
import { logger } from '../logger.js';
import { OWNER_ID, type Repository, type User } from '../repositories/types.js';
import './session.js';

const scrypt = promisify(scryptCb) as (password: string, salt: Buffer, keylen: number) => Promise<Buffer>;

const COOKIE = 'pt_session';
const SESSION_DAYS = 30;
const MAX_SESSIONS = 20;
const MAX_FAILURES = 5;
const LOCK_MS = 60_000;
/** How many accounts or addresses the wrong-password counters remember before starting over. */
const MAX_TRACKED = 10_000;

const sha = (s: string) => createHash('sha256').update(s).digest('hex');
const sameText = (a: string, b: string) => timingSafeEqual(Buffer.from(sha(a), 'hex'), Buffer.from(sha(b), 'hex'));
const cookieOf = (req: Request) => {
  for (const part of (req.headers.cookie ?? '').split(';')) {
    const [k, ...v] = part.trim().split('=');
    if (k === COOKIE) return v.join('=');
  }
  return null;
};

type Handler = (req: Request, res: Response) => Promise<unknown>;
const wrap = (fn: Handler) => (req: Request, res: Response, next: NextFunction) => fn(req, res).catch(next);

/** Counts wrong tries per key (an account, or an address guessing invite codes) and locks that key for a minute after five. */
function lockouts(now: () => number) {
  const tries = new Map<string, { failures: number; lockedUntil: number }>();
  return {
    locked: (key: string) => now() < (tries.get(key)?.lockedUntil ?? 0),
    fail(key: string) {
      if (tries.size >= MAX_TRACKED && !tries.has(key)) tries.clear();
      const t = tries.get(key) ?? { failures: 0, lockedUntil: 0 };
      t.failures += 1;
      if (t.failures >= MAX_FAILURES) {
        t.failures = 0;
        t.lockedUntil = now() + LOCK_MS;
      }
      tries.set(key, t);
    },
    clear: (key: string) => tries.delete(key),
  };
}

export interface AuthOptions {
  /** Sign-up needs this code. Unset means sign-up is closed. */
  inviteCode?: string;
  /** Gives the owner's account (made before accounts had emails) its email, the first time it is seen without one. */
  ownerEmail?: string;
  now?: () => number;
}

/**
 * Accounts and login. Each person signs up with an invite code and logs in with email and password; a session
 * cookie then says who they are. The guard puts that user's own repository on the request, which is the only way
 * routes reach data. Until the first account exists the app is open (so it can be set up) and acts as the owner.
 */
export function createAuth(repo: Repository, { inviteCode, ownerEmail, now = Date.now }: AuthOptions = {}): { router: Router; guard: RequestHandler } {
  const locks = lockouts(now);
  let anyUsers = false;
  const configured = async () => {
    if (!anyUsers) anyUsers = (await repo.countUsers()) > 0;
    return anyUsers;
  };

  // OWNER_EMAIL is applied once, to an owner account that has no email yet.
  let ownerChecked = false;
  const owner = async () => {
    let o = await repo.getUser(OWNER_ID);
    if (o && !ownerChecked) {
      ownerChecked = true;
      const wanted = z.string().trim().toLowerCase().email().max(254).safeParse(ownerEmail);
      if (o.email === null && wanted.success) {
        try {
          o = (await repo.setUserEmail(OWNER_ID, wanted.data)) ?? o;
          logger.info('owner email set from OWNER_EMAIL');
        } catch {
          logger.warn('OWNER_EMAIL could not be set: another account already uses it');
        }
      }
    }
    return o;
  };

  const userOf = async (req: Request): Promise<User | null> => {
    const token = cookieOf(req);
    if (!token) return null;
    const session = await repo.findSession(sha(token), now());
    return session ? repo.getUser(session.userId) : null;
  };
  const setCookie = (res: Response, value: string, maxAge: number) =>
    res.setHeader('Set-Cookie', `${COOKIE}=${value}; HttpOnly; SameSite=Lax; Path=/; Max-Age=${maxAge}`);
  const startSession = async (res: Response, user: User) => {
    const token = randomBytes(32).toString('base64url');
    await repo.createSession(user.id, sha(token), now() + SESSION_DAYS * 86_400_000, MAX_SESSIONS);
    setCookie(res, token, SESSION_DAYS * 86_400);
  };
  const fail = (res: Response, status: number, code: string, message: string) => res.status(status).json({ error: { code, message } });
  const hashPassword = async (password: string) => {
    const salt = randomBytes(16);
    return { passwordSalt: salt.toString('base64'), passwordHash: (await scrypt(password, salt, 64)).toString('base64') };
  };
  /** What the browser is told about who is signed in. Never the hash. */
  const view = async (user: User | null) => ({
    configured: await configured(),
    authenticated: !!user,
    name: user?.name ?? null,
    email: user?.email ?? null,
    isOwner: user?.id === OWNER_ID,
    signupOpen: !!inviteCode,
  });

  const password = z.string().min(8, 'Use at least 8 characters').max(200, 'Keep the password under 200 characters');
  const name = z.string().trim().min(1, 'Enter your name').max(40, 'Keep the name under 40 characters');
  const email = z.string().trim().toLowerCase().email('Enter a valid email address').max(254, 'That email is too long');
  const isDuplicate = (err: unknown) => /unique|duplicate/i.test(String(err));
  const r = Router();

  r.get('/me', wrap(async (req, res) => {
    await owner();
    res.json(await view(await userOf(req)));
  }));

  // First run only: creates the owner's account. Refused once any account exists.
  r.post('/setup', wrap(async (req, res) => {
    if (await configured()) return fail(res, 409, 'already_set_up', 'A login already exists. Log in instead.');
    const parsed = z.object({ name, password, email: email.optional() }).safeParse(req.body);
    if (!parsed.success) return fail(res, 400, 'invalid', parsed.error.issues[0]?.message ?? 'Invalid input');
    const user = await repo.createUser({ name: parsed.data.name, email: parsed.data.email ?? null, ...(await hashPassword(parsed.data.password)) });
    anyUsers = true;
    await startSession(res, user);
    logger.info('owner account created');
    res.status(201).json(await view(user));
  }));

  // Invite-only: needs the code in INVITE_CODE. With no code configured, nobody can sign up.
  r.post('/signup', wrap(async (req, res) => {
    if (!inviteCode) return fail(res, 403, 'signup_closed', 'Sign-up isn’t open right now.');
    if (!(await configured())) return fail(res, 409, 'not_set_up', 'The owner’s account has to be created first.');
    const from = `invite:${req.ip ?? ''}`;
    if (locks.locked(from)) return fail(res, 429, 'locked', 'Too many wrong invite codes. Wait a minute and try again.');
    const parsed = z.object({ name, email, password, inviteCode: z.string().max(200) }).safeParse(req.body);
    if (!parsed.success) return fail(res, 400, 'invalid', parsed.error.issues[0]?.message ?? 'Invalid input');
    if (!sameText(parsed.data.inviteCode.trim(), inviteCode)) {
      locks.fail(from);
      logger.warn('sign-up refused: wrong invite code');
      return fail(res, 403, 'bad_invite', 'That invite code isn’t right.');
    }
    if (await repo.findUserByEmail(parsed.data.email)) return fail(res, 409, 'email_taken', 'An account with this email already exists. Log in instead.');
    let user: User;
    try {
      user = await repo.createUser({ name: parsed.data.name, email: parsed.data.email, ...(await hashPassword(parsed.data.password)) });
    } catch (err) {
      if (isDuplicate(err)) return fail(res, 409, 'email_taken', 'An account with this email already exists. Log in instead.');
      throw err;
    }
    await startSession(res, user);
    logger.info('account created', { userId: user.id });
    res.status(201).json(await view(user));
  }));

  r.post('/login', wrap(async (req, res) => {
    if (!(await configured())) return fail(res, 409, 'not_set_up', 'Create a login first.');
    const given = typeof req.body?.password === 'string' ? (req.body.password as string).slice(0, 200) : '';
    const sentEmail = req.body?.email;
    let user: User | null;
    let key: string;
    if (sentEmail === undefined || sentEmail === null || sentEmail === '') {
      // The owner's account from before emails: password alone, until it has an email.
      const o = await owner();
      if (!o || o.email !== null) return fail(res, 400, 'email_required', 'Enter your email.');
      user = o;
      key = `user:${o.id}`;
    } else {
      const parsed = email.safeParse(sentEmail);
      if (!parsed.success) return fail(res, 400, 'invalid', 'Enter a valid email address');
      await owner();
      user = await repo.findUserByEmail(parsed.data);
      key = `email:${parsed.data}`;
    }
    if (locks.locked(key)) return fail(res, 429, 'locked', 'Too many wrong passwords. Wait a minute and try again.');
    // An unknown email costs the same work as a known one, so the answer doesn't reveal which emails have accounts.
    const hash = await scrypt(given, Buffer.from(user?.passwordSalt ?? 'bm8tc3VjaC1hY2NvdW50', 'base64'), 64);
    const stored = user ? Buffer.from(user.passwordHash, 'base64') : null;
    if (!given || !user || !stored || stored.length !== hash.length || !timingSafeEqual(hash, stored)) {
      locks.fail(key);
      logger.warn('login failed');
      return fail(res, 401, 'wrong_password', sentEmail ? 'That email or password isn’t right.' : 'That password isn’t right.');
    }
    locks.clear(key);
    await startSession(res, user);
    res.json(await view(user));
  }));

  r.post('/logout', wrap(async (req, res) => {
    const token = cookieOf(req);
    if (token) await repo.deleteSession(sha(token));
    setCookie(res, '', 0);
    res.json(await view(null));
  }));

  const guard: RequestHandler = (req, res, next) => {
    if (req.path === '/health' || req.path.startsWith('/auth/')) return next();
    (async () => {
      let userId: number;
      if (!(await configured())) userId = OWNER_ID; // nothing to protect yet: first-run setup
      else {
        const user = await userOf(req);
        if (!user) return fail(res, 401, 'unauthenticated', 'Log in to continue.');
        userId = user.id;
      }
      req.userId = userId;
      req.userRepo = repo.forUser(userId);
      next();
    })().catch(next);
  };

  return { router: r, guard };
}
