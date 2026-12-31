import { createLocalJWKSet, exportJWK, generateKeyPair, SignJWT, type JWK } from 'jose';
import request from 'supertest';
import { beforeAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { MockSource } from '../src/mcp/mockSource.js';
import { MemoryRepository } from '../src/repositories/memoryRepository.js';
import { createGoogleVerifier, GoogleTokenError } from '../src/security/google.js';

// Test-only values. Tokens are signed with keys made here, standing in for Google's.
const CLIENT = 'test-client.apps.googleusercontent.com';
const INVITE = ['test', 'only', 'invite'].join('-');
const SECRET = ['test', 'only', 'pass', 'phrase'].join('-');
let googleKey: CryptoKey;
let strangerKey: CryptoKey;
let jwks: ReturnType<typeof createLocalJWKSet>;

beforeAll(async () => {
  const g = await generateKeyPair('RS256');
  const s = await generateKeyPair('RS256');
  googleKey = g.privateKey;
  strangerKey = s.privateKey;
  const pub: JWK = { ...(await exportJWK(g.publicKey)), kid: 'google-test', alg: 'RS256', use: 'sig' };
  jwks = createLocalJWKSet({ keys: [pub] });
});

const token = (claims: Record<string, unknown>, opts: { key?: CryptoKey; aud?: string; iss?: string; exp?: string | number } = {}) =>
  new SignJWT({ email_verified: true, ...claims })
    .setProtectedHeader({ alg: 'RS256', kid: 'google-test' })
    .setIssuer(opts.iss ?? 'https://accounts.google.com')
    .setAudience(opts.aud ?? CLIENT)
    .setIssuedAt()
    .setExpirationTime(opts.exp ?? '10m')
    .sign(opts.key ?? googleKey);

const make = (env: Record<string, string> = {}, google = true) => {
  const repo = new MemoryRepository();
  const { app } = createApp(loadConfig({ INDMONEY_MODE: 'mock', INVITE_CODE: INVITE, ...env } as NodeJS.ProcessEnv), repo, new MockSource(), {
    googleVerifier: google ? createGoogleVerifier([CLIENT], jwks) : undefined,
  });
  return { app, repo };
};
const cookieFrom = (res: request.Response) => String(res.headers['set-cookie']?.[0] ?? '').split(';')[0];
const owner = async (app: ReturnType<typeof make>['app'], email = 'owner@example.com') =>
  request(app).post('/api/auth/setup').send({ name: 'Owner', email, password: SECRET });

describe('Google token check', () => {
  it('accepts a token Google signed for this app, with its account, email and name', async () => {
    const verify = createGoogleVerifier([CLIENT], jwks);
    expect(await verify(await token({ sub: 'g-1', email: 'A@Example.com', name: 'Asha' }))).toEqual({
      sub: 'g-1', email: 'a@example.com', emailVerified: true, name: 'Asha',
    });
  });

  it('refuses tokens for another app, from another issuer, expired, or signed by anyone else', async () => {
    const verify = createGoogleVerifier([CLIENT], jwks);
    const claims = { sub: 'g-1', email: 'a@example.com' };
    await expect(verify(await token(claims, { aud: 'someone-else.apps.googleusercontent.com' }))).rejects.toBeInstanceOf(GoogleTokenError);
    await expect(verify(await token(claims, { iss: 'https://evil.example.com' }))).rejects.toBeInstanceOf(GoogleTokenError);
    await expect(verify(await token(claims, { exp: Math.floor(Date.now() / 1000) - 3600 }))).rejects.toBeInstanceOf(GoogleTokenError);
    await expect(verify(await token(claims, { key: strangerKey }))).rejects.toBeInstanceOf(GoogleTokenError);
    await expect(verify('not-a-token')).rejects.toBeInstanceOf(GoogleTokenError);
  });
});

describe('POST /api/auth/google', () => {
  it('is off unless the server has Google client IDs, and says so in /auth/me', async () => {
    const off = make({}, false);
    await owner(off.app);
    expect((await request(off.app).get('/api/auth/me')).body.googleEnabled).toBe(false);
    expect((await request(off.app).post('/api/auth/google').send({ idToken: 'x' })).status).toBe(404);

    const on = make();
    expect((await request(on.app).get('/api/auth/me')).body.googleEnabled).toBe(true);
  });

  it('links an existing account by its verified email, then signs in by Google account even if the email changes', async () => {
    const { app, repo } = make();
    await owner(app);
    const first = await request(app).post('/api/auth/google').send({ idToken: await token({ sub: 'g-owner', email: 'owner@example.com' }) });
    expect(first.status).toBe(200);
    expect(first.body).toMatchObject({ authenticated: true, name: 'Owner', email: 'owner@example.com', isOwner: true });
    expect(repo.users[0].googleSub).toBe('g-owner');
    expect((await request(app).get('/api/goals').set('Cookie', cookieFrom(first))).status).toBe(200);

    const again = await request(app).post('/api/auth/google').send({ idToken: await token({ sub: 'g-owner', email: 'renamed@example.com' }) });
    expect(again.body).toMatchObject({ authenticated: true, email: 'owner@example.com', isOwner: true });
    // The password still works too.
    expect((await request(app).post('/api/auth/login').send({ email: 'owner@example.com', password: SECRET })).status).toBe(200);
  });

  it('never links by an email Google has not verified', async () => {
    const { app, repo } = make();
    await owner(app);
    const res = await request(app).post('/api/auth/google').send({ idToken: await token({ sub: 'g-x', email: 'owner@example.com', email_verified: false }) });
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('email_unverified');
    expect(repo.users[0].googleSub).toBeNull();
  });

  it('refuses a second Google account for an email already linked to another', async () => {
    const { app } = make();
    await owner(app);
    await request(app).post('/api/auth/google').send({ idToken: await token({ sub: 'g-owner', email: 'owner@example.com' }) });
    const other = await request(app).post('/api/auth/google').send({ idToken: await token({ sub: 'g-impostor', email: 'owner@example.com' }) });
    expect(other.status).toBe(409);
    expect(other.body.error.code).toBe('google_mismatch');
  });

  it('makes a new account only with the invite code, as its own separate user', async () => {
    const { app, repo } = make();
    await owner(app);
    const idToken = await token({ sub: 'g-asha', email: 'asha@example.com', name: 'Asha Menon' });

    const noCode = await request(app).post('/api/auth/google').send({ idToken });
    expect(noCode.status).toBe(403);
    expect(noCode.body.error.code).toBe('invite_required');
    const wrong = await request(app).post('/api/auth/google').send({ idToken, inviteCode: 'nope-nope-nope' });
    expect(wrong.body.error.code).toBe('bad_invite');
    expect(repo.users).toHaveLength(1);

    const made = await request(app).post('/api/auth/google').send({ idToken, inviteCode: INVITE });
    expect(made.status).toBe(200);
    expect(made.body).toMatchObject({ authenticated: true, name: 'Asha Menon', email: 'asha@example.com', isOwner: false });
    expect(repo.users[1]).toMatchObject({ email: 'asha@example.com', googleSub: 'g-asha' });
    // Next time no invite code is needed.
    expect((await request(app).post('/api/auth/google').send({ idToken })).body).toMatchObject({ authenticated: true, isOwner: false });
    // Upstox stays the owner's.
    expect((await request(app).post('/api/connections/upstox/sync-once').set('Cookie', cookieFrom(made))).status).toBe(403);
  });

  it('refuses new people when sign-up is closed', async () => {
    const { app } = make({ INVITE_CODE: '' });
    await owner(app);
    const res = await request(app).post('/api/auth/google').send({ idToken: await token({ sub: 'g-new', email: 'new@example.com' }), inviteCode: INVITE });
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('signup_closed');
  });

  it('with open sign-up, makes new accounts without an invite code, by Google or by email', async () => {
    const { app, repo } = make({ INVITE_CODE: '', OPEN_SIGNUP: 'true' });
    await owner(app);
    expect((await request(app).get('/api/auth/me')).body).toMatchObject({ signupOpen: true, inviteRequired: false });

    const viaGoogle = await request(app).post('/api/auth/google').send({ idToken: await token({ sub: 'g-ravi', email: 'ravi@example.com', name: 'Ravi' }) });
    expect(viaGoogle.body).toMatchObject({ authenticated: true, name: 'Ravi', isOwner: false });

    const viaEmail = await request(app).post('/api/auth/signup').send({ name: 'Meera', email: 'meera@example.com', password: SECRET });
    expect(viaEmail.status).toBe(201);
    expect(viaEmail.body).toMatchObject({ authenticated: true, name: 'Meera', isOwner: false });
    expect(repo.users.map((u) => u.email)).toEqual(['owner@example.com', 'ravi@example.com', 'meera@example.com']);
  });

  it('rejects bad tokens and stops repeated attempts', async () => {
    const { app } = make();
    await owner(app);
    const bad = await token({ sub: 'g-1', email: 'owner@example.com' }, { key: strangerKey });
    for (let i = 0; i < 5; i++) expect((await request(app).post('/api/auth/google').send({ idToken: bad })).body.error.code).toBe('bad_google_token');
    const locked = await request(app).post('/api/auth/google').send({ idToken: await token({ sub: 'g-owner', email: 'owner@example.com' }) });
    expect(locked.status).toBe(429);
  });
});
