import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { MockSource } from '../src/mcp/mockSource.js';
import { MemoryRepository } from '../src/repositories/memoryRepository.js';

const PASS = ['owner', 'test', 'phrase'].join('-');
const cookieFrom = (res: request.Response) => String(res.headers['set-cookie']?.[0] ?? '').split(';')[0];

/** A connection whose Connect fails with an unexpected error that mentions secrets. */
class BrokenSource extends MockSource {
  override async startAuthorization(): Promise<never> {
    throw new TypeError('Registration failed for Bearer abc.def.ghi with key sk-ant-api03-abcdefghijklmnop at https://x.example/cb?code=one-time-code&state=s1');
  }
}

async function signedIn(repo: MemoryRepository) {
  const { app } = createApp(loadConfig({ INDMONEY_MODE: 'mock' } as NodeJS.ProcessEnv), repo, new BrokenSource());
  const setup = await request(app).post('/api/auth/setup').send({ name: 'Owner', email: 'owner@example.com', password: PASS });
  expect(setup.status).toBe(201);
  return { app, cookie: cookieFrom(setup) };
}

describe('application_error_log', () => {
  it('stores each 500 with where it happened and who it was for, without secrets', async () => {
    const repo = new MemoryRepository();
    const { app, cookie } = await signedIn(repo);
    const res = await request(app).post('/api/connections/indmoney/authorize?code=one-time-code').set('Cookie', cookie);
    expect(res.status).toBe(500);
    expect(res.body).toEqual({ error: { code: 'upstream_error', message: 'Internal server error' } });

    await new Promise((r) => setTimeout(r, 0));
    expect(repo.errors).toHaveLength(1);
    const [entry] = repo.errors;
    expect(entry).toMatchObject({
      method: 'POST', path: '/api/connections/indmoney/authorize', status: 500, errorCode: 'upstream_error', errorName: 'TypeError', userId: 1,
    });
    const stored = JSON.stringify(entry);
    expect(stored).toContain('Registration failed for Bearer [REDACTED]');
    for (const secret of ['abc.def.ghi', 'sk-ant-api03', 'one-time-code', 's1&']) expect(stored).not.toContain(secret);
    expect(entry.stack).toMatch(/^TypeError: Registration failed/);
  });

  it('does not store expected errors, and a failure to store never changes the reply', async () => {
    const repo = new MemoryRepository();
    const { app, cookie } = await signedIn(repo);
    // A 404 and a sign-in required (401) are expected answers, not application errors.
    expect((await request(app).get('/api/nothing-here').set('Cookie', cookie)).status).toBe(404);
    expect((await request(app).get('/api/budget')).status).toBe(401);
    expect(repo.errors).toHaveLength(0);

    repo.recordApplicationError = async () => {
      throw new Error('database is down');
    };
    const res = await request(app).post('/api/connections/indmoney/authorize').set('Cookie', cookie);
    expect(res.status).toBe(500);
    expect(res.body.error.message).toBe('Internal server error');
  });
});
