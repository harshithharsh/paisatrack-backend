import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { MockSource } from '../src/mcp/mockSource.js';
import { MemoryRepository } from '../src/repositories/memoryRepository.js';

const make = () => {
  const repo = new MemoryRepository();
  const { app } = createApp(loadConfig({ INDMONEY_MODE: 'mock' } as NodeJS.ProcessEnv), repo, new MockSource());
  return { app, repo };
};
// Test-only values for this in-memory app.
const SECRET = ['test', 'only', 'pass', 'phrase'].join('-');
const cookieFrom = (res: request.Response) => String(res.headers['set-cookie']?.[0] ?? '').split(';')[0];

describe('login', () => {
  it('is open until a login is created, then needs a session for everything but auth and health', async () => {
    const { app, repo } = make();
    expect((await request(app).get('/api/auth/me')).body).toEqual({ configured: false, authenticated: false, name: null });
    expect((await request(app).get('/api/goals')).status).toBe(200);

    expect((await request(app).post('/api/auth/setup').send({ name: 'Harshith', password: 'short' })).status).toBe(400);
    const setup = await request(app).post('/api/auth/setup').send({ name: ' Harshith ', password: SECRET });
    expect(setup.status).toBe(201);
    expect(setup.body).toEqual({ configured: true, authenticated: true, name: 'Harshith' });
    expect(setup.headers['set-cookie'][0]).toMatch(/HttpOnly; SameSite=Lax/);
    const cookie = cookieFrom(setup);

    // The password is stored only as a salted hash, and the session only as a hash of its token.
    const stored = JSON.stringify([await repo.getSecret('auth:account'), await repo.getSecret('auth:sessions')]);
    expect(stored).not.toContain(SECRET);
    expect(stored).not.toContain(cookie.split('=')[1]);

    const blocked = await request(app).get('/api/goals');
    expect(blocked.status).toBe(401);
    expect(blocked.body.error.code).toBe('unauthenticated');
    expect((await request(app).post('/api/budget/transactions').send({})).status).toBe(401);
    expect((await request(app).get('/api/health')).status).toBe(200);
    expect((await request(app).get('/api/goals').set('Cookie', cookie)).status).toBe(200);
    expect((await request(app).get('/api/auth/me').set('Cookie', cookie)).body.authenticated).toBe(true);
    expect((await request(app).get('/api/goals').set('Cookie', 'pt_session=made-up')).status).toBe(401);

    // A second setup can't replace the login.
    expect((await request(app).post('/api/auth/setup').send({ name: 'Other', password: SECRET })).status).toBe(409);
  });

  it('logs in with the right password, logs out, and locks after repeated wrong passwords', async () => {
    const { app } = make();
    const first = cookieFrom(await request(app).post('/api/auth/setup').send({ name: 'Harshith', password: SECRET }));

    const out = await request(app).post('/api/auth/logout').set('Cookie', first);
    expect(out.body).toEqual({ configured: true, authenticated: false, name: 'Harshith' });
    expect((await request(app).get('/api/goals').set('Cookie', first)).status).toBe(401);

    const wrong = await request(app).post('/api/auth/login').send({ password: 'not-the-one' });
    expect(wrong.status).toBe(401);
    expect(wrong.headers['set-cookie']).toBeUndefined();

    const ok = await request(app).post('/api/auth/login').send({ password: SECRET });
    expect(ok.status).toBe(200);
    expect((await request(app).get('/api/goals').set('Cookie', cookieFrom(ok))).status).toBe(200);

    for (let i = 0; i < 5; i++) await request(app).post('/api/auth/login').send({ password: 'not-the-one' });
    const locked = await request(app).post('/api/auth/login').send({ password: SECRET });
    expect(locked.status).toBe(429);
    expect(locked.body.error.code).toBe('locked');
  });
});
