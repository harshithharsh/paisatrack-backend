import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { MockSource } from '../src/mcp/mockSource.js';
import { MemoryRepository } from '../src/repositories/memoryRepository.js';
import { hostnameOf } from '../src/security/hostCheck.js';
import { UpstoxClient } from '../src/upstox/client.js';

const ENC = 'ab'.repeat(32);
const KEY = 'sk-ant-api03-abcdefghijklmnopqrstuvwxyz1234';
const setup = (extra: Record<string, string> = {}) => {
  const repo = new MemoryRepository();
  const { app } = createApp(loadConfig({ INDMONEY_MODE: 'mock', ...extra } as NodeJS.ProcessEnv), repo, new MockSource(), {
    upstox: new UpstoxClient(undefined), env: {},
  });
  return { app, repo };
};

describe('network safety', () => {
  it('listens on this computer only unless told otherwise', () => {
    expect(loadConfig({ INDMONEY_MODE: 'mock' } as NodeJS.ProcessEnv).HOST).toBe('127.0.0.1');
  });

  it('answers only requests addressed to localhost (blocks DNS rebinding)', async () => {
    const { app } = setup();
    expect((await request(app).get('/api/health').set('Host', 'localhost:4100')).status).toBe(200);
    expect((await request(app).get('/api/health').set('Host', '127.0.0.1:4100')).status).toBe(200);
    expect((await request(app).get('/api/health').set('Host', '[::1]:4100')).status).toBe(200);
    const evil = await request(app).get('/api/settings/assistant').set('Host', 'evil.example:4100');
    expect(evil.status).toBe(421);
    expect(evil.body.error.code).toBe('host_not_allowed');
    expect((await request(app).get('/api/health').set('Host', '192.168.1.20:4100')).status).toBe(421);
  });

  it('reads host names from Host headers', () => {
    expect(hostnameOf('LocalHost:5173')).toBe('localhost');
    expect(hostnameOf('[::1]:4100')).toBe('::1');
    expect(hostnameOf(undefined)).toBeNull();
  });
});

describe('saved AI keys', () => {
  it('are stored encrypted when an encryption key is set, and still work', async () => {
    const { app, repo } = setup({ TOKEN_ENCRYPTION_KEY: ENC });
    await request(app).put('/api/settings/assistant').send({ apiKey: KEY });
    const stored = await repo.forUser(1).getSetting('assistant:anthropic_api_key');
    expect(stored).toMatch(/^v1:/);
    expect(stored).not.toContain(KEY);
    expect((await request(app).get('/api/settings/assistant')).body.apiKey).toMatchObject({ configured: true, last4: '1234' });
  });

  it('encrypts a key saved before encryption was set up, the next time it is read', async () => {
    const { app, repo } = setup({ TOKEN_ENCRYPTION_KEY: ENC });
    await repo.forUser(1).setSetting('assistant:gemini_api_key', 'AIzaSyOldPlainKey0123456789abcdefghijk');
    expect((await request(app).get('/api/settings/assistant')).body.gemini.apiKey).toMatchObject({ configured: true, last4: 'hijk' });
    expect(await repo.forUser(1).getSetting('assistant:gemini_api_key')).toMatch(/^v1:/);
  });
});
