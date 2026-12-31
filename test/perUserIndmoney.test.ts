import { randomBytes } from 'node:crypto';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { IndmoneyMcpSource } from '../src/mcp/indmoneySource.js';
import { OAUTH_KEYS, PersistentOAuthProvider } from '../src/mcp/oauthProvider.js';
import type { PortfolioFetch, PortfolioSource } from '../src/mcp/types.js';
import { MemoryRepository } from '../src/repositories/memoryRepository.js';
import { OWNER_ID } from '../src/repositories/types.js';
import { SecretBox } from '../src/security/crypto.js';
import { startAutoRefreshForAll } from '../src/services/autoRefresh.js';
import { UpstoxClient } from '../src/upstox/client.js';

const INVITE = ['test', 'only', 'invite'].join('-');
const PASS_A = ['owner', 'test', 'phrase'].join('-');
const PASS_B = ['guest', 'test', 'phrase'].join('-');
const CALLBACK = 'https://api.example.com/api/connections/indmoney/callback';
const cookieFrom = (res: request.Response) => String(res.headers['set-cookie']?.[0] ?? '').split(';')[0];
const encryptionKey = () => randomBytes(32).toString('base64');

describe('INDmoney sign-in, one per person', () => {
  it('keeps each person’s tokens apart and shares only the app’s registration', async () => {
    const repo = new MemoryRepository();
    const box = new SecretBox(encryptionKey());
    const owner = new PersistentOAuthProvider(repo.forUser(OWNER_ID), repo, box, CALLBACK, 'portfolio:read');
    const guest = new PersistentOAuthProvider(repo.forUser(2), repo, box, CALLBACK, 'portfolio:read');

    await owner.saveClientInformation({ client_id: 'paisatrack' });
    await owner.saveTokens({ access_token: 'owner-token', token_type: 'Bearer' });

    // The registration is the app's, so the guest reuses it; the owner's tokens are not theirs.
    expect(await guest.clientInformation()).toEqual({ client_id: 'paisatrack' });
    expect(await guest.tokens()).toBeUndefined();

    await guest.saveTokens({ access_token: 'guest-token', token_type: 'Bearer' });
    expect((await owner.tokens())?.access_token).toBe('owner-token');
    expect((await guest.tokens())?.access_token).toBe('guest-token');
    // Stored where expected: tokens under each person, the registration app-wide.
    expect(repo.forUser(OWNER_ID).secrets.has(OAUTH_KEYS.tokens)).toBe(true);
    expect(repo.forUser(2).secrets.has(OAUTH_KEYS.tokens)).toBe(true);
    expect(repo.secrets.has(OAUTH_KEYS.tokens)).toBe(false);
    expect(repo.secrets.has(OAUTH_KEYS.client)).toBe(true);
    expect(await repo.usersWithIndmoneySignIn()).toEqual([OWNER_ID, 2]);

    // The guest disconnecting signs out only the guest.
    await guest.invalidateCredentials('all');
    expect(await guest.tokens()).toBeUndefined();
    expect((await owner.tokens())?.access_token).toBe('owner-token');
    expect(await owner.clientInformation()).toEqual({ client_id: 'paisatrack' });
    expect(await repo.usersWithIndmoneySignIn()).toEqual([OWNER_ID]);
  });

  it('uses INDMONEY_ACCESS_TOKEN for the owner only', async () => {
    const repo = new MemoryRepository();
    const config = loadConfig({ INDMONEY_ACCESS_TOKEN: 'owners-own-token', TOKEN_ENCRYPTION_KEY: encryptionKey() } as NodeJS.ProcessEnv);
    const owner = new IndmoneyMcpSource(config, repo, repo.forUser(OWNER_ID), { useAccessToken: true });
    const guest = new IndmoneyMcpSource(config, repo, repo.forUser(2), { useAccessToken: false });
    expect(owner.authMethod()).toBe('static_token');
    expect(await owner.isAuthorized()).toBe(true);
    // Anyone else signs in with their own INDmoney account and never gets the owner's portfolio.
    expect(guest.authMethod()).toBe('oauth');
    expect(await guest.isAuthorized()).toBe(false);
  });
});

/** A stand-in INDmoney connection that returns one fund named after its person. */
class FakeSource implements PortfolioSource {
  readonly dataSource = 'indmoney' as const;
  readonly serverUrl = 'https://mcp.indmoney.example/mcp';
  signedIn = false;
  codes: string[] = [];
  constructor(private readonly label: string) {}
  authMethod() {
    return 'oauth' as const;
  }
  async isAuthorized() {
    return this.signedIn;
  }
  async startAuthorization() {
    return { authorized: false as const, authorizationUrl: `https://indmoney.example/authorize?for=${this.label}` };
  }
  async completeAuthorization(code: string) {
    this.codes.push(code);
    this.signedIn = true;
  }
  async disconnect() {
    this.signedIn = false;
  }
  async listTools() {
    return [];
  }
  async fetchPortfolio(): Promise<PortfolioFetch> {
    const holdings = [{ name: `${this.label} FUND`, asset_class: 'Mutual Funds', units: 1, invested_amount: 100, current_value: 120, broker: 'INDmoney' }];
    return { tools: [], calls: [{ tool: 'networth_holdings', role: 'holdings', args: {}, payload: { holdings }, error: null }], warnings: [] };
  }
}

async function twoPeople() {
  const repo = new MemoryRepository();
  const sources = new Map<number, FakeSource>();
  const sourceFor = (userId: number) => {
    if (!sources.has(userId)) sources.set(userId, new FakeSource(userId === OWNER_ID ? 'OWNER' : `USER${userId}`));
    return sources.get(userId)!;
  };
  const { app } = createApp(loadConfig({ INVITE_CODE: INVITE } as NodeJS.ProcessEnv), repo, sourceFor, { upstox: new UpstoxClient(undefined) });
  const setup = await request(app).post('/api/auth/setup').send({ name: 'Owner', email: 'owner@example.com', password: PASS_A });
  const signup = await request(app).post('/api/auth/signup').send({ name: 'Guest', email: 'guest@example.com', password: PASS_B, inviteCode: INVITE, consent: true });
  expect([setup.status, signup.status]).toEqual([201, 201]);
  const as = (cookie: string) => ({
    get: (path: string) => request(app).get(`/api${path}`).set('Cookie', cookie),
    post: (path: string) => request(app).post(`/api${path}`).set('Cookie', cookie),
  });
  return { repo, sourceFor, a: as(cookieFrom(setup)), b: as(cookieFrom(signup)), guestId: Number(repo.users[1].id) };
}

describe('Connecting INDmoney, for every user', () => {
  it('lets a non-owner connect their own INDmoney account and sync into their own data only', async () => {
    const { a, b, sourceFor, guestId } = await twoPeople();

    // The guest's connection is their own: Connect opens a sign-in for them, and the callback finishes theirs.
    expect((await b.get('/connections/indmoney')).body).toMatchObject({ status: 'authorization_required', authorized: false });
    expect((await b.post('/connections/indmoney/authorize')).body.authorizationUrl).toContain(`for=USER${guestId}`);
    const back = await b.get('/connections/indmoney/callback?code=guest-code&state=s');
    expect(back.status).toBe(302);
    expect(back.headers.location).toContain('auth=success');
    expect(sourceFor(guestId).codes).toEqual(['guest-code']);
    expect(sourceFor(OWNER_ID).codes).toEqual([]);
    expect((await a.get('/connections/indmoney')).body.authorized).toBe(false);

    // The guest refreshes: their fund lands in their portfolio, not the owner's.
    expect((await b.post('/sync/refresh')).body.ok).toBe(true);
    const guestHoldings = (await b.get('/portfolio/holdings')).body.holdings.map((h: { assetName: string }) => h.assetName);
    expect(guestHoldings).toEqual([`USER${guestId} FUND`]);
    expect((await a.get('/portfolio/holdings')).body).toMatchObject({ available: false, holdings: [] });
    expect((await a.get('/connections/indmoney')).body.lastSync).toBeNull();

    // The owner connects and refreshes too: each sees only their own fund.
    await a.get('/connections/indmoney/callback?code=owner-code&state=s');
    expect((await a.post('/sync/refresh')).body.ok).toBe(true);
    expect((await a.get('/portfolio/holdings')).body.holdings.map((h: { assetName: string }) => h.assetName)).toEqual(['OWNER FUND']);
    expect((await b.get('/portfolio/holdings')).body.holdings.map((h: { assetName: string }) => h.assetName)).toEqual([`USER${guestId} FUND`]);

    // Disconnecting signs out only that person.
    await b.post('/connections/indmoney/disconnect');
    expect((await b.get('/connections/indmoney')).body.authorized).toBe(false);
    expect((await a.get('/connections/indmoney')).body.authorized).toBe(true);
  });

  it('two people can refresh at the same time', async () => {
    const { a, b } = await twoPeople();
    await a.get('/connections/indmoney/callback?code=x&state=s');
    await b.get('/connections/indmoney/callback?code=y&state=s');
    const [ra, rb] = await Promise.all([a.post('/sync/refresh'), b.post('/sync/refresh')]);
    expect([ra.status, rb.status]).toEqual([200, 200]);
  });
});

describe('Automatic refresh for everyone signed in', () => {
  it('refreshes each person whose last sync is old, one after another, and carries on past a failure', async () => {
    const refreshed: number[] = [];
    const syncs = new Map([1, 2, 3].map((id) => [id, {
      isRunning: false,
      refresh: async () => {
        refreshed.push(id);
        if (id === 2) throw new Error('INDmoney session expired');
        return { status: 'success' } as never;
      },
    }]));
    const fresh = new Date().toISOString();
    const stop = startAutoRefreshForAll({
      users: async () => [1, 2, 3],
      syncFor: (id) => syncs.get(id)!,
      // Person 3 synced a moment ago, so only 1 and 2 are due.
      repoFor: (id) => ({ lastSuccessfulSync: async () => (id === 3 ? ({ finishedAt: fresh } as never) : null) }),
      dataSource: 'indmoney',
      everyHours: 24,
      checkMs: 10,
    });
    await new Promise((r) => setTimeout(r, 40));
    stop();
    expect(refreshed.slice(0, 2)).toEqual([1, 2]);
    expect(refreshed).not.toContain(3);
  });
});
