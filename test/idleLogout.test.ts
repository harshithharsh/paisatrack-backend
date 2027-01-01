import express from 'express';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { loadConfig } from '../src/config.js';
import { MemoryRepository } from '../src/repositories/memoryRepository.js';
import { createAuth } from '../src/security/auth.js';

// Test-only value for this in-memory app.
const SECRET = ['test', 'only', 'idle', 'phrase'].join('-');
const MIN = 60_000;

function make(idleMinutes?: number) {
  let t = Date.parse('2027-01-01T10:00:00Z');
  const repo = new MemoryRepository();
  const { router, guard } = createAuth(repo, { now: () => t, idleMinutes });
  const app = express();
  app.use(express.json());
  app.use('/api/auth', router);
  app.use('/api', guard, (_req, res) => res.json({ ok: true }));
  return { app, repo, wait: (ms: number) => { t += ms; } };
}

async function signIn(app: express.Express) {
  const res = await request(app).post('/api/auth/setup').send({ name: 'Owner', email: 'owner@example.com', password: SECRET });
  return String(res.headers['set-cookie']?.[0] ?? '').split(';')[0];
}

describe('signing out after an hour without use', () => {
  it('keeps a sign-in that is used, and ends one left for over an hour', async () => {
    const { app, repo, wait } = make();
    const cookie = await signIn(app);
    // Used every 50 minutes for hours: stays signed in.
    for (let i = 0; i < 5; i++) {
      wait(50 * MIN);
      expect((await request(app).get('/api/goals').set('Cookie', cookie)).status).toBe(200);
    }
    wait(61 * MIN);
    const res = await request(app).get('/api/goals').set('Cookie', cookie);
    expect(res.status).toBe(401);
    expect(res.body.error.code).toBe('unauthenticated');
    expect((await request(app).get('/api/auth/me').set('Cookie', cookie)).body.authenticated).toBe(false);
    // The idle session is gone for good, not just refused.
    expect(repo.sessions).toHaveLength(0);
  });

  it('tells the web app the limit, and the limit can be changed', async () => {
    const { app, wait } = make(15);
    const cookie = await signIn(app);
    expect((await request(app).get('/api/auth/me').set('Cookie', cookie)).body.idleMinutes).toBe(15);
    wait(16 * MIN);
    expect((await request(app).get('/api/goals').set('Cookie', cookie)).status).toBe(401);
  });

  it('reads SESSION_IDLE_MINUTES, 60 by default', () => {
    expect(loadConfig({ INDMONEY_MODE: 'mock' } as NodeJS.ProcessEnv).SESSION_IDLE_MINUTES).toBe(60);
    expect(loadConfig({ INDMONEY_MODE: 'mock', SESSION_IDLE_MINUTES: '30' } as NodeJS.ProcessEnv).SESSION_IDLE_MINUTES).toBe(30);
    expect(() => loadConfig({ INDMONEY_MODE: 'mock', SESSION_IDLE_MINUTES: '1' } as NodeJS.ProcessEnv)).toThrow();
  });
});
