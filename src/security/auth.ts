import { createHash, randomBytes, scrypt as scryptCb, timingSafeEqual } from 'node:crypto';
import { promisify } from 'node:util';
import { Router, type NextFunction, type Request, type RequestHandler, type Response } from 'express';
import { z } from 'zod';
import { logger } from '../logger.js';
import { OWNER_ID, type Repository, type User } from '../repositories/types.js';
import './session.js';
import { GoogleTokenError, type GoogleVerifier } from './google.js';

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
  /** Sign-up needs this code. Unset means sign-up is closed, unless openSignup is on. */
  inviteCode?: string;
  /** Anyone can sign up, without an invite code. Each account still sees only its own data. */
  openSignup?: boolean;
  /** Gives the owner's account (made before accounts had emails) its email, the first time it is seen without one. */
  ownerEmail?: string;
  /** Checks Google ID tokens. Unset = Google sign-in is off. */
  googleVerifier?: GoogleVerifier;
  /** Mark the session cookie Secure (HTTPS only). On when the app is served over HTTPS. */
  secureCookie?: boolean;
  /** Sign out a session nobody has used for this many minutes. Default 60. */
  idleMinutes?: number;
  now?: () => number;
}

/**
 * Accounts and login. Each person signs up with an invite code and logs in with email and password; a session
 * cookie then says who they are. The guard puts that user's own repository on the request, which is the only way
 * routes reach data. Until the first account exists the app is open (so it can be set up) and acts as the owner.
 */
export function createAuth(repo: Repository, { inviteCode, openSignup = false, ownerEmail, googleVerifier, secureCookie = false, idleMinutes = 60, now = Date.now }: AuthOptions = {}): { router: Router; guard: RequestHandler } {
  const locks = lockouts(now);
  /** Who can make a new account: nobody, people with the invite code, or anyone. */
  const signupMode: 'closed' | 'invite' | 'open' = openSignup ? 'open' : inviteCode ? 'invite' : 'closed';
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
    const session = await repo.findSession(sha(token), now(), idleMinutes * 60_000);
    return session ? repo.getUser(session.userId) : null;
  };
  const setCookie = (res: Response, value: string, maxAge: number) =>
    res.setHeader('Set-Cookie', `${COOKIE}=${value}; HttpOnly;${secureCookie ? ' Secure;' : ''} SameSite=Lax; Path=/; Max-Age=${maxAge}`);
  const startSession = async (res: Response, user: User) => {
    const token = randomBytes(32).toString('base64url');
    await repo.createSession(user.id, sha(token), now() + SESSION_DAYS * 86_400_000, MAX_SESSIONS, now());
    setCookie(res, token, SESSION_DAYS * 86_400);
  };
  const fail = (res: Response, status: number, code: string, message: string) => res.status(status).json({ error: { code, message } });
  /** Keeps when a new account agreed to the privacy policy (India's DPDP Act asks that consent can be shown). */
  const recordConsent = async (req: Request, userId: number) => {
    if (req.body?.consent !== true) return;
    await repo.forUser(userId).setSetting('consent:privacy', JSON.stringify({ policy: '2026-11-19', at: new Date(now()).toISOString() }));
  };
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
    signupOpen: signupMode !== 'closed',
    inviteRequired: signupMode === 'invite',
    googleEnabled: !!googleVerifier,
    /** The app signs you out after this many minutes without use. */
    idleMinutes,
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
    // The first account is the owner (admin): it needs an email like every other account, to log in with it.
    if (!String(req.body?.email ?? '').trim()) return fail(res, 400, 'invalid', 'Enter your email address');
    const parsed = z.object({ name, password, email }).safeParse(req.body);
    if (!parsed.success) return fail(res, 400, 'invalid', parsed.error.issues[0]?.message ?? 'Invalid input');
    const user = await repo.createUser({ name: parsed.data.name, email: parsed.data.email, ...(await hashPassword(parsed.data.password)) });
    await recordConsent(req, user.id);
    anyUsers = true;
    await startSession(res, user);
    logger.info('owner account created');
    res.status(201).json(await view(user));
  }));

  // Sign-up: open to anyone (OPEN_SIGNUP), invite-only (the code in INVITE_CODE), or closed when neither is set.
  r.post('/signup', wrap(async (req, res) => {
    if (signupMode === 'closed') return fail(res, 403, 'signup_closed', 'Sign-up isn’t open right now.');
    if (!(await configured())) return fail(res, 409, 'not_set_up', 'The owner’s account has to be created first.');
    const from = `invite:${req.ip ?? ''}`;
    if (locks.locked(from)) return fail(res, 429, 'locked', 'Too many wrong invite codes. Wait a minute and try again.');
    const parsed = z.object({ name, email, password, inviteCode: z.string().max(200).optional() }).safeParse(req.body);
    if (!parsed.success) return fail(res, 400, 'invalid', parsed.error.issues[0]?.message ?? 'Invalid input');
    if (signupMode === 'invite' && !parsed.data.inviteCode?.trim()) return fail(res, 403, 'invite_required', 'Enter your invite code.');
    if (signupMode === 'invite' && !sameText(parsed.data.inviteCode!.trim(), inviteCode!)) {
      locks.fail(from);
      logger.warn('sign-up refused: wrong invite code');
      return fail(res, 403, 'bad_invite', 'That invite code isn’t right.');
    }
    if (await repo.findUserByEmail(parsed.data.email)) return fail(res, 409, 'email_taken', 'An account with this email already exists. Log in instead.');
    let user: User;
    try {
      user = await repo.createUser({ name: parsed.data.name, email: parsed.data.email, ...(await hashPassword(parsed.data.password)) });
      await recordConsent(req, user.id);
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

  /**
   * Sign in with Google. The phone sends the ID token Google gave it; the server checks it (signature, issuer, audience,
   * expiry) and that Google has verified the email. Then: the Google account already linked signs in; else an account
   * with the same verified email is linked and signs in; else a new account is made, which needs the invite code.
   */
  r.post('/google', wrap(async (req, res) => {
    if (!googleVerifier) return fail(res, 404, 'google_disabled', 'Google sign-in isn’t set up on this server.');
    if (!(await configured())) return fail(res, 409, 'not_set_up', 'The owner’s account has to be created first.');
    const from = `google:${req.ip ?? ''}`;
    if (locks.locked(from)) return fail(res, 429, 'locked', 'Too many failed sign-ins. Wait a minute and try again.');
    const parsed = z.object({ idToken: z.string().min(1).max(8192), inviteCode: z.string().max(200).optional() }).safeParse(req.body);
    if (!parsed.success) return fail(res, 400, 'invalid', 'Send the Google sign-in token');

    let identity;
    try {
      identity = await googleVerifier(parsed.data.idToken);
    } catch (err) {
      if (!(err instanceof GoogleTokenError)) throw err;
      locks.fail(from);
      logger.warn('Google sign-in refused: token did not verify');
      return fail(res, 401, 'bad_google_token', 'Google sign-in didn’t go through. Try again.');
    }
    if (!identity.emailVerified) return fail(res, 403, 'email_unverified', 'Google hasn’t verified this email address yet.');
    const emailOk = email.safeParse(identity.email);
    if (!emailOk.success) return fail(res, 400, 'invalid', 'Google didn’t share a usable email address.');

    let user = await repo.findUserByGoogleSub(identity.sub);
    if (!user) {
      const byEmail = await repo.findUserByEmail(emailOk.data);
      if (byEmail) {
        if (byEmail.googleSub && byEmail.googleSub !== identity.sub) {
          return fail(res, 409, 'google_mismatch', 'This email is linked to a different Google account.');
        }
        user = await repo.setUserGoogleSub(byEmail.id, identity.sub);
        logger.info('Google account linked', { userId: byEmail.id });
      }
    }
    if (!user) {
      // A new person: same rule as sign-up with a password, so Google can't be used to get round it.
      if (signupMode === 'closed') return fail(res, 403, 'signup_closed', 'Sign-up isn’t open right now.');
      if (signupMode === 'invite') {
        const code = parsed.data.inviteCode?.trim();
        if (!code) return fail(res, 403, 'invite_required', 'You’re new here: enter your invite code, then continue with Google.');
        if (!sameText(code, inviteCode!)) {
          locks.fail(from);
          return fail(res, 403, 'bad_invite', 'That invite code isn’t right.');
        }
      }
      const displayName = (identity.name ?? emailOk.data.split('@')[0]).trim().slice(0, 40) || 'PaisaTrack user';
      try {
        // Google-only accounts get a random password nobody knows; they sign in with Google.
        const created = await repo.createUser({ name: displayName, email: emailOk.data, ...(await hashPassword(randomBytes(32).toString('base64url'))) });
        await recordConsent(req, created.id);
        user = await repo.setUserGoogleSub(created.id, identity.sub);
      } catch (err) {
        if (isDuplicate(err)) return fail(res, 409, 'email_taken', 'An account with this email already exists. Log in instead.');
        throw err;
      }
      anyUsers = true;
      logger.info('account created with Google', { userId: user?.id });
    }
    if (!user) throw new Error('Google sign-in could not find or create the account');
    locks.clear(from);
    await startSession(res, user);
    res.json(await view(user));
  }));

  /**
   * Delete my account (Apple requires this in the app; India's DPDP Act gives the right to erasure). The person types
   * DELETE to confirm, which works for Google accounts too (they have no password). Everything they own goes with it.
   * The owner's account holds the INDmoney link and cannot be deleted from the app.
   */
  r.post('/delete-account', wrap(async (req, res) => {
    const user = await userOf(req);
    if (!user) return fail(res, 401, 'unauthenticated', 'Log in to continue.');
    if (req.body?.confirm !== 'DELETE') return fail(res, 400, 'confirm', 'Type DELETE to confirm.');
    if (user.id === OWNER_ID) return fail(res, 409, 'owner', 'The owner account can’t be deleted from the app.');
    await repo.deleteUser(user.id);
    logger.info('account deleted');
    setCookie(res, '', 0);
    res.json(await view(null));
  }));

  /** Changes the signed-in person's own name (shown in the app; sign-in still uses email or Google). */
  r.put('/name', wrap(async (req, res) => {
    const user = await userOf(req);
    if (!user) return fail(res, 401, 'unauthenticated', 'Log in to continue.');
    const parsed = z.object({ name }).safeParse(req.body);
    if (!parsed.success) return fail(res, 400, 'invalid', parsed.error.issues[0]?.message ?? 'Enter your name');
    res.json(await view(await repo.setUserName(user.id, parsed.data.name)));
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
