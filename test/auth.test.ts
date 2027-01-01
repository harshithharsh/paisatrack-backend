import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { MockSource } from '../src/mcp/mockSource.js';
import { MemoryRepository } from '../src/repositories/memoryRepository.js';

const INVITE = ['test', 'only', 'invite'].join('-');
const make = (env: Record<string, string> = {}) => {
  const repo = new MemoryRepository();
  const { app } = createApp(loadConfig({ INDMONEY_MODE: 'mock', ...env } as NodeJS.ProcessEnv), repo, new MockSource());
  return { app, repo };
};
// Test-only values for this in-memory app.
const SECRET = ['test', 'only', 'pass', 'phrase'].join('-');
const OTHER = ['another', 'test', 'phrase'].join('-');
const cookieFrom = (res: request.Response) => String(res.headers['set-cookie']?.[0] ?? '').split(';')[0];
const signedOut = { authenticated: false, name: null, email: null, isOwner: false };

describe('login', () => {
  it('is open until a login is created, then needs a session for everything but auth and health', async () => {
    const { app, repo } = make();
    expect((await request(app).get('/api/auth/me')).body).toEqual({ configured: false, ...signedOut, signupOpen: false, inviteRequired: false, googleEnabled: false, idleMinutes: 60 });
    expect((await request(app).get('/api/goals')).status).toBe(200);

    expect((await request(app).post('/api/auth/setup').send({ name: 'Harshith', password: 'short' })).status).toBe(400);
    // The first account is the admin: it needs an email too.
    const noEmail = await request(app).post('/api/auth/setup').send({ name: 'Harshith', password: SECRET });
    expect(noEmail.status).toBe(400);
    expect(noEmail.body.error.message).toBe('Enter your email address');
    expect((await request(app).post('/api/auth/setup').send({ name: 'Harshith', email: 'not-an-email', password: SECRET })).status).toBe(400);
    const setup = await request(app).post('/api/auth/setup').send({ name: ' Harshith ', email: 'owner@example.com', password: SECRET });
    expect(setup.status).toBe(201);
    expect(setup.body).toEqual({ configured: true, authenticated: true, name: 'Harshith', email: 'owner@example.com', isOwner: true, signupOpen: false, inviteRequired: false, googleEnabled: false, idleMinutes: 60 });
    expect(setup.headers['set-cookie'][0]).toMatch(/HttpOnly; SameSite=Lax/);
    const cookie = cookieFrom(setup);

    // The password is stored only as a salted hash, and the session only as a hash of its token.
    const stored = JSON.stringify([repo.users, repo.sessions]);
    expect(stored).not.toContain(SECRET);
    expect(stored).not.toContain(cookie.split('=')[1]);
    expect(repo.sessions).toMatchObject([{ userId: 1 }]);

    const blocked = await request(app).get('/api/goals');
    expect(blocked.status).toBe(401);
    expect(blocked.body.error.code).toBe('unauthenticated');
    expect((await request(app).post('/api/budget/transactions').send({ account: { kind: 'cash', name: 'Cash' }, })).status).toBe(401);
    expect((await request(app).get('/api/health')).status).toBe(200);
    expect((await request(app).get('/api/goals').set('Cookie', cookie)).status).toBe(200);
    expect((await request(app).get('/api/auth/me').set('Cookie', cookie)).body.authenticated).toBe(true);
    expect((await request(app).get('/api/goals').set('Cookie', 'pt_session=made-up')).status).toBe(401);

    // A second setup can't replace the login.
    expect((await request(app).post('/api/auth/setup').send({ name: 'Other', email: 'owner@example.com', password: SECRET })).status).toBe(409);
  });

  it('marks the session cookie Secure only when the app is served over HTTPS', async () => {
    const plain = await request(make().app).post('/api/auth/setup').send({ name: 'Harshith', email: 'owner@example.com', password: SECRET });
    expect(plain.headers['set-cookie'][0]).not.toMatch(/Secure/);
    const https = make({ FRONTEND_URL: 'https://paisatrack.example.com', BACKEND_URL: 'https://paisatrack.example.com' });
    const secure = await request(https.app).post('/api/auth/setup').send({ name: 'Harshith', email: 'owner@example.com', password: SECRET });
    expect(secure.headers['set-cookie'][0]).toMatch(/HttpOnly; Secure; SameSite=Lax/);
  });

  it('lets the web app on its own subdomain call the API with its session cookie, and no other site', async () => {
    const web = 'https://paisatrack.example.com';
    const { app } = make({ FRONTEND_URL: web, BACKEND_URL: 'https://api-paisatrack.example.com' });
    const at = (r: request.Test) => r.set('Host', 'api-paisatrack.example.com');
    // The browser's preflight for a JSON POST from the web app is allowed, with credentials.
    const pre = await at(request(app).options('/api/auth/setup')).set('Origin', web)
      .set('Access-Control-Request-Method', 'POST').set('Access-Control-Request-Headers', 'content-type');
    expect(pre.status).toBe(204);
    expect(pre.headers['access-control-allow-origin']).toBe(web);
    expect(pre.headers['access-control-allow-credentials']).toBe('true');
    // Signing in from the web app sets a Secure cookie for the API's host, which the browser sends back.
    const setup = await at(request(app).post('/api/auth/setup')).set('Origin', web).send({ name: 'Harshith', email: 'owner@example.com', password: SECRET });
    expect(setup.headers['access-control-allow-origin']).toBe(web);
    expect(setup.headers['access-control-allow-credentials']).toBe('true');
    expect(setup.headers['set-cookie'][0]).toMatch(/HttpOnly; Secure; SameSite=Lax; Path=\//);
    expect(setup.headers['set-cookie'][0]).not.toMatch(/Domain=/);
    const me = await at(request(app).get('/api/auth/me')).set('Origin', web).set('Cookie', cookieFrom(setup));
    expect(me.body.authenticated).toBe(true);
    // Another site is told only the web app's origin may read: its browser blocks the answer.
    const other = await at(request(app).get('/api/auth/me')).set('Origin', 'https://evil.example.net');
    expect(other.headers['access-control-allow-origin']).toBe(web);
  });

  it('lets the owner from before emails log in with the password alone, logs out, and locks after repeated wrong passwords', async () => {
    const { app, repo } = make();
    const first = cookieFrom(await request(app).post('/api/auth/setup').send({ name: 'Harshith', email: 'owner@example.com', password: SECRET }));
    repo.users[0].email = null; // an owner account made before accounts had emails

    const out = await request(app).post('/api/auth/logout').set('Cookie', first);
    // Signed out, nobody's name is shown.
    expect(out.body).toEqual({ configured: true, ...signedOut, signupOpen: false, inviteRequired: false, googleEnabled: false, idleMinutes: 60 });
    expect((await request(app).get('/api/goals').set('Cookie', first)).status).toBe(401);

    const wrong = await request(app).post('/api/auth/login').send({ password: 'not-the-one' });
    expect(wrong.status).toBe(401);
    expect(wrong.headers['set-cookie']).toBeUndefined();

    const ok = await request(app).post('/api/auth/login').send({ password: SECRET });
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({ authenticated: true, name: 'Harshith', isOwner: true });
    expect((await request(app).get('/api/goals').set('Cookie', cookieFrom(ok))).status).toBe(200);

    for (let i = 0; i < 5; i++) await request(app).post('/api/auth/login').send({ password: 'not-the-one' });
    const locked = await request(app).post('/api/auth/login').send({ password: SECRET });
    expect(locked.status).toBe(429);
    expect(locked.body.error.code).toBe('locked');
  });

  it('gives the owner an email from OWNER_EMAIL, after which the password alone is not enough', async () => {
    const repo = new MemoryRepository();
    const mock = { INDMONEY_MODE: 'mock' } as NodeJS.ProcessEnv;
    await request(createApp(loadConfig(mock), repo, new MockSource()).app).post('/api/auth/setup').send({ name: 'Harshith', email: 'owner@example.com', password: SECRET });
    repo.users[0].email = null; // an owner account made before accounts had emails
    // The same data, restarted with OWNER_EMAIL set.
    const { app } = createApp(loadConfig({ ...mock, OWNER_EMAIL: 'Owner@Example.com' } as NodeJS.ProcessEnv), repo, new MockSource());
    expect((await request(app).post('/api/auth/login').send({ password: SECRET })).body.error.code).toBe('email_required');
    const ok = await request(app).post('/api/auth/login').send({ email: ' OWNER@example.com ', password: SECRET });
    expect(ok.body).toMatchObject({ authenticated: true, email: 'owner@example.com', isOwner: true });
  });
});

describe('sign-up', () => {
  const person = { name: 'Asha', email: 'asha@example.com', password: OTHER, inviteCode: INVITE };
  const withOwner = async (env: Record<string, string> = { INVITE_CODE: INVITE }) => {
    const made = make(env);
    await request(made.app).post('/api/auth/setup').send({ name: 'Harshith', email: 'owner@example.com', password: SECRET });
    return made;
  };

  it('is refused when no invite code is configured', async () => {
    const { app, repo } = await withOwner({});
    expect((await request(app).get('/api/auth/me')).body.signupOpen).toBe(false);
    const res = await request(app).post('/api/auth/signup').send(person);
    expect(res.status).toBe(403);
    expect(res.body.error.code).toBe('signup_closed');
    expect(repo.users).toHaveLength(1);
  });

  it('needs the right invite code, a valid email and a real password', async () => {
    const { app, repo } = await withOwner();
    expect((await request(app).get('/api/auth/me')).body.signupOpen).toBe(true);
    const bad = await request(app).post('/api/auth/signup').send({ ...person, inviteCode: 'guess-guess' });
    expect(bad.status).toBe(403);
    expect(bad.body.error.code).toBe('bad_invite');
    const missing = await request(app).post('/api/auth/signup').send({ ...person, inviteCode: undefined });
    expect([missing.status, missing.body.error.code]).toEqual([403, 'invite_required']);
    expect((await request(app).post('/api/auth/signup').send({ ...person, email: 'not-an-email' })).status).toBe(400);
    expect((await request(app).post('/api/auth/signup').send({ ...person, password: 'short' })).status).toBe(400);
    expect(repo.users).toHaveLength(1);
  });

  it('creates an account that is signed in, is not the owner, and logs in by email', async () => {
    const { app, repo } = await withOwner();
    const res = await request(app).post('/api/auth/signup').send({ ...person, email: ' Asha@Example.com ' });
    expect(res.status).toBe(201);
    expect(res.body).toEqual({ configured: true, authenticated: true, name: 'Asha', email: 'asha@example.com', isOwner: false, signupOpen: true, inviteRequired: true, googleEnabled: false, idleMinutes: 60 });
    expect(JSON.stringify(repo.users)).not.toContain(OTHER);
    expect((await request(app).get('/api/goals').set('Cookie', cookieFrom(res))).status).toBe(200);

    const again = await request(app).post('/api/auth/signup').send({ ...person, name: 'Copy' });
    expect(again.status).toBe(409);
    expect(again.body.error.code).toBe('email_taken');

    const login = await request(app).post('/api/auth/login').send({ email: 'ASHA@example.com', password: OTHER });
    expect(login.body).toMatchObject({ authenticated: true, name: 'Asha', isOwner: false });
    expect((await request(app).get('/api/auth/me').set('Cookie', cookieFrom(login))).body).toMatchObject({ name: 'Asha', email: 'asha@example.com' });
    // Each password opens only its own account, and an unknown email reads the same as a wrong password.
    const crossed = await request(app).post('/api/auth/login').send({ email: 'asha@example.com', password: SECRET });
    const unknown = await request(app).post('/api/auth/login').send({ email: 'nobody@example.com', password: SECRET });
    expect([crossed.status, unknown.status]).toEqual([401, 401]);
    expect(unknown.body).toEqual(crossed.body);
    // The owner now has an email, so a password alone opens nothing.
    expect((await request(app).post('/api/auth/login').send({ password: OTHER })).status).toBe(400);
  });

  it('locks one account after repeated wrong passwords without locking anyone else', async () => {
    const { app } = await withOwner();
    await request(app).post('/api/auth/signup').send(person);
    for (let i = 0; i < 5; i++) await request(app).post('/api/auth/login').send({ email: person.email, password: 'not-the-one' });
    expect((await request(app).post('/api/auth/login').send({ email: person.email, password: OTHER })).status).toBe(429);
    expect((await request(app).post('/api/auth/login').send({ email: 'owner@example.com', password: SECRET })).status).toBe(200);
  });

  it('stops invite-code guessing after five wrong codes', async () => {
    const { app, repo } = await withOwner();
    for (let i = 0; i < 5; i++) await request(app).post('/api/auth/signup').send({ ...person, inviteCode: `guess-${i}-guess` });
    const res = await request(app).post('/api/auth/signup').send(person);
    expect(res.status).toBe(429);
    expect(repo.users).toHaveLength(1);
  });

  it('behind a proxy on this machine, locks out the guesser only, by their forwarded address', async () => {
    const { app, repo } = await withOwner();
    for (let i = 0; i < 5; i++) {
      await request(app).post('/api/auth/signup').set('X-Forwarded-For', '203.0.113.5').send({ ...person, inviteCode: `guess-${i}-guess` });
    }
    expect((await request(app).post('/api/auth/signup').set('X-Forwarded-For', '203.0.113.5').send(person)).status).toBe(429);
    // Someone else coming through the same proxy is not locked out.
    expect((await request(app).post('/api/auth/signup').set('X-Forwarded-For', '198.51.100.9').send(person)).status).toBe(201);
    expect(repo.users).toHaveLength(2);
  });

  it('behind a CDN and the host’s proxy (TRUST_PROXY=2), locks out the guesser by their real address, however they fake it', async () => {
    const { app, repo } = await withOwner({ INVITE_CODE: INVITE, TRUST_PROXY: '2' });
    // Each request arrives as: what the visitor claims, then their real address, then the CDN's (added by the host's proxy).
    for (let i = 0; i < 5; i++) {
      await request(app).post('/api/auth/signup').set('X-Forwarded-For', `10.9.9.${i}, 203.0.113.5, 192.0.2.10`).send({ ...person, inviteCode: `guess-${i}-guess` });
    }
    expect((await request(app).post('/api/auth/signup').set('X-Forwarded-For', '10.9.9.99, 203.0.113.5, 192.0.2.10').send(person)).status).toBe(429);
    // Someone else through the same CDN is not locked out.
    expect((await request(app).post('/api/auth/signup').set('X-Forwarded-For', '198.51.100.9, 192.0.2.10').send(person)).status).toBe(201);
    expect(repo.users).toHaveLength(2);
  });

  it('refuses TRUST_PROXY=true and out-of-range proxy counts, and reads the other forms', () => {
    const trust = (v: string) => loadConfig({ TRUST_PROXY: v } as NodeJS.ProcessEnv).TRUST_PROXY;
    expect(() => trust('true')).toThrow(/fake their address/);
    expect(() => trust('11')).toThrow(/0 to 10/);
    expect(trust('')).toBe('loopback');
    expect(trust('2')).toBe(2);
    expect(trust('false')).toBe(false);
    expect(trust('loopback, 10.0.0.0/8')).toBe('loopback, 10.0.0.0/8');
  });

describe('changing your name', () => {
  it('renames only the signed-in person, checks the name, and needs a session', async () => {
    const { app, repo } = make({ OPEN_SIGNUP: 'true' });
    const owner = cookieFrom(await request(app).post('/api/auth/setup').send({ name: 'Owner', email: 'owner@example.com', password: SECRET }));
    expect((await request(app).put('/api/auth/name').send({ name: 'Nobody' })).status).toBe(401);
    expect((await request(app).put('/api/auth/name').set('Cookie', owner).send({ name: '   ' })).status).toBe(400);
    const res = await request(app).put('/api/auth/name').set('Cookie', owner).send({ name: '  Harshith A S ' });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ authenticated: true, name: 'Harshith A S', isOwner: true });
    expect((await request(app).get('/api/auth/me').set('Cookie', owner)).body.name).toBe('Harshith A S');
    expect(repo.users.map((u) => u.name)).toEqual(['Harshith A S']);
  });
});

});
