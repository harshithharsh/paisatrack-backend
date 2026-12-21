import type Anthropic from '@anthropic-ai/sdk';
import pg from 'pg';
import request from 'supertest';
import { afterAll, describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { migrate } from '../src/db/pool.js';
import { MockSource } from '../src/mcp/mockSource.js';
import { MemoryRepository } from '../src/repositories/memoryRepository.js';
import { PgRepository } from '../src/repositories/pgRepository.js';
import type { Repository } from '../src/repositories/types.js';
import type { CreateMessage } from '../src/services/assistant.js';
import { UpstoxClient } from '../src/upstox/client.js';

/**
 * Two people, one app: each must see and change only their own data, through every route, the assistant's tools
 * and its Undo calls. Runs against the in-memory repository always, and against real PostgreSQL too when
 * TEST_DATABASE_URL names a throwaway database (its name must contain "test"; it is wiped first).
 */
const INVITE = ['test', 'only', 'invite'].join('-');
const PASS_A = ['owner', 'test', 'phrase'].join('-');
const PASS_B = ['guest', 'test', 'phrase'].join('-');
const KEY = 'sk-ant-api03-abcdefghijklmnopqrstuvwxyz1234';
const MONTH = '2026-11';

type Block = Anthropic.Beta.BetaContentBlock;
type Turn = { stop: Anthropic.Beta.BetaMessage['stop_reason']; content: Block[] };
const tool = (id: string, name: string, input: unknown) => ({ type: 'tool_use', id, name, input }) as unknown as Block;
const text = (t: string) => ({ type: 'text', text: t, citations: null }) as unknown as Block;

const pools: pg.Pool[] = [];
afterAll(async () => {
  await Promise.all(pools.map((p) => p.end()));
});

const backends: { name: string; make: () => Promise<Repository> }[] = [{ name: 'in memory', make: async () => new MemoryRepository() }];
const testDb = process.env.TEST_DATABASE_URL;
if (testDb) {
  if (!/test/i.test(new URL(testDb).pathname)) throw new Error('TEST_DATABASE_URL must name a throwaway database with "test" in its name');
  backends.push({
    name: 'PostgreSQL',
    make: async () => {
      const pool = new pg.Pool({ connectionString: testDb, max: 5 });
      pools.push(pool);
      await pool.query('DROP SCHEMA public CASCADE; CREATE SCHEMA public;');
      await migrate(pool);
      return new PgRepository(pool);
    },
  });
}

type Agent = ReturnType<typeof agent>;
function agent(app: Parameters<typeof request>[0], cookie: string) {
  return {
    get: (path: string) => request(app).get(`/api${path}`).set('Cookie', cookie),
    post: (path: string, body?: object) => request(app).post(`/api${path}`).set('Cookie', cookie).send(body),
    put: (path: string, body?: object) => request(app).put(`/api${path}`).set('Cookie', cookie).send(body),
    patch: (path: string, body?: object) => request(app).patch(`/api${path}`).set('Cookie', cookie).send(body),
    del: (path: string, body?: object) => request(app).delete(`/api${path}`).set('Cookie', cookie).send(body),
  };
}
const cookieFrom = (res: request.Response) => String(res.headers['set-cookie']?.[0] ?? '').split(';')[0];

/** One of everything a person can enter, each labelled with `tag` so a leak is easy to spot. */
async function fill(u: Agent, tag: string) {
  const ok = (res: request.Response) => {
    expect(res.status, `${res.request.method} ${res.request.url}: ${JSON.stringify(res.body)}`).toBe(201);
    return res.body as { id: number };
  };
  // Both people use the same category and account names: names only have to be unique per person.
  const category = ok(await u.post('/budget/categories', { name: 'Daily Living', kind: 'expense' }));
  const item = ok(await u.post('/budget/items', { categoryId: category.id, name: `${tag} groceries`, planned: 5000 }));
  const account = ok(await u.post('/budget/accounts', { kind: 'bank', name: 'Savings', balance: 1000 }));
  const txn = ok(await u.post('/budget/transactions', {
    date: `${MONTH}-10`, amount: 320, categoryId: category.id, itemId: item.id, account: { kind: 'bank', name: 'Savings' }, description: `${tag} lunch`,
  }));
  const investment = ok(await u.post('/investments/manual', { name: `${tag} gold`, assetType: 'Gold', quantity: 10, investedAmount: 50000, currentValue: 60000 }));
  const liability = ok(await u.post('/liabilities/manual', { name: `${tag} car loan`, kind: 'loan', lender: null, amount: 200000, dueDate: null }));
  const goal = ok(await u.post('/goals', { name: `${tag} house`, kind: 'save', targetAmount: 900000, targetDate: '2030-01-01', assetTypes: ['Gold'] }));
  const reward = ok(await u.post('/rewards', { name: 'Airline miles', points: 1200, value: 600, expiresOn: null }));
  // Recurring payments are kept per person (their ids are numbered per person too, so there is no one else's to guess).
  const recurring = ok(await u.post('/recurring', { direction: 'out', name: `${tag} rent`, amount: 25000, day: 5 }));
  return { tag, category, item, account, txn, investment, liability, goal, reward, recurring };
}

/** Everything a person can read back, as one string. */
async function everything(u: Agent) {
  const paths = [
    `/budget?month=${MONTH}`, '/budget/cashflow', '/goals', '/investments/manual', '/liabilities/manual', '/rewards', '/recurring',
    '/dashboard/summary', '/portfolio/holdings', '/portfolio/allocation', '/portfolio/liabilities', '/portfolio/performance',
    '/portfolio/hidden', '/settings/assistant', '/assistant/brief',
  ];
  const parts: string[] = [];
  for (const p of paths) {
    const res = await u.get(p);
    expect(res.status, p).toBe(200);
    parts.push(JSON.stringify(res.body));
  }
  return parts.join('\n');
}

describe.each(backends)('two users, $name', ({ make }) => {
  async function world(env: NodeJS.ProcessEnv = {}) {
    const repo = await make();
    let script: Turn[] = [];
    const create: CreateMessage = async (params) => {
      const turn = script.shift();
      if (!turn) throw new Error('No more scripted turns');
      return { id: 'msg', type: 'message', role: 'assistant', model: params.model, content: turn.content, stop_reason: turn.stop } as unknown as Anthropic.Beta.BetaMessage;
    };
    const { app } = createApp(loadConfig({ INDMONEY_MODE: 'mock', INVITE_CODE: INVITE } as NodeJS.ProcessEnv), repo, new MockSource(), {
      upstox: new UpstoxClient(undefined), fx: { usdInr: async () => ({ rate: 94, asOf: '2026-11-07T00:00:00.000Z' }), inrRates: async () => ({ rates: { INR: 1, USD: 94, EUR: 100 }, asOf: '2026-11-07T00:00:00.000Z' }) },
      env, assistantClient: () => create,
    });
    const setup = await request(app).post('/api/auth/setup').send({ name: 'Owner', email: 'owner@example.com', password: PASS_A });
    const signup = await request(app).post('/api/auth/signup').send({ name: 'Guest', email: 'guest@example.com', password: PASS_B, inviteCode: INVITE, consent: true });
    expect([setup.status, signup.status]).toEqual([201, 201]);
    const a = agent(app, cookieFrom(setup));
    const b = agent(app, cookieFrom(signup));
    /** One chat message whose reply is scripted: the model "calls" these tools, then answers. */
    const chat = async (u: Agent, calls: Block[]) => {
      script = [{ stop: 'tool_use', content: calls }, { stop: 'end_turn', content: [text('ok')] }];
      const res = await u.post('/assistant/chat', { messages: [{ role: 'user', content: 'go' }] });
      expect(res.status, JSON.stringify(res.body)).toBe(200);
      const results = (res.body.messages as { role: string; content: unknown }[])
        .flatMap((m) => (Array.isArray(m.content) ? m.content : []) as { type: string; is_error?: boolean; content?: string }[])
        .filter((blk) => blk.type === 'tool_result');
      return { body: res.body as { changes: { summary: string; undo: { method: string; path: string; body?: object } }[] }, results };
    };
    return { app, a, b, chat };
  }

  it('each person sees only their own entries', async () => {
    const { a, b } = await world();
    const mine = { a: await fill(a, 'OWNERDATA'), b: await fill(b, 'GUESTDATA') };
    const seenByA = await everything(a);
    const seenByB = await everything(b);
    expect(seenByA).toContain('OWNERDATA lunch');
    expect(seenByA).toContain('OWNERDATA gold');
    expect(seenByA).toContain('OWNERDATA car loan');
    expect(seenByA).toContain('OWNERDATA house');
    expect(seenByA).not.toContain('GUESTDATA');
    expect(seenByB).toContain('GUESTDATA lunch');
    expect(seenByB).toContain('GUESTDATA house');
    expect(seenByB).not.toContain('OWNERDATA');
    // Ids are not reused between people, so guessing one never lands on your own row by accident.
    expect(mine.a.txn.id).not.toBe(mine.b.txn.id);
    expect(mine.a.goal.id).not.toBe(mine.b.goal.id);
    // Each sees one transaction, one goal, one investment and one debt: their own.
    for (const [u, own] of [[a, mine.a], [b, mine.b]] as const) {
      expect((await u.get(`/budget?month=${MONTH}`)).body.transactions.map((t: { id: number }) => t.id)).toEqual([own.txn.id]);
      expect((await u.get('/goals')).body.goals.map((g: { id: number }) => g.id)).toEqual([own.goal.id]);
      expect((await u.get('/investments/manual')).body.investments.map((x: { id: number }) => x.id)).toEqual([own.investment.id]);
      expect((await u.get('/liabilities/manual')).body.liabilities.map((x: { id: number }) => x.id)).toEqual([own.liability.id]);
      expect((await u.get('/rewards')).body.programs.map((x: { id: number }) => x.id)).toEqual([own.reward.id]);
      expect((await u.get('/recurring')).body.items.map((x: { name: string }) => x.name)).toEqual([`${own.tag} rent`]);
    }
  });

  it('nobody can read, edit or delete another person’s entries by id, in either direction', async () => {
    const { a, b } = await world();
    const data = { a: await fill(a, 'OWNERDATA'), b: await fill(b, 'GUESTDATA') };

    for (const [me, mine, victim, theirs] of [[b, data.b, a, data.a], [a, data.a, b, data.b]] as const) {
      const before = await everything(victim);
      const txnBody = { date: `${MONTH}-11`, amount: 1, categoryId: theirs.category.id, itemId: null, account: { kind: 'cash', name: 'Cash' }, description: 'HIJACK' };
      const goalBody = { name: 'HIJACK', kind: 'save', targetAmount: 1, targetDate: '2031-01-01', assetTypes: ['Gold'] };
      const attempts: [string, Promise<request.Response>][] = [
        // Budget
        ['edit transaction', me.put(`/budget/transactions/${theirs.txn.id}`, { ...txnBody, categoryId: mine.category.id })],
        ['delete transaction', me.del(`/budget/transactions/${theirs.txn.id}`)],
        ['add transaction to their category', me.post('/budget/transactions', txnBody)],
        ['edit category', me.put(`/budget/categories/${theirs.category.id}`, { name: 'HIJACK', kind: 'income' })],
        ['delete category', me.del(`/budget/categories/${theirs.category.id}`)],
        ['add line to their category', me.post('/budget/items', { categoryId: theirs.category.id, name: 'HIJACK', planned: 1 })],
        ['edit line', me.put(`/budget/items/${theirs.item.id}`, { name: 'HIJACK', planned: 1 })],
        ['read line history', me.get(`/budget/items/${theirs.item.id}/history`)],
        ['delete line', me.del(`/budget/items/${theirs.item.id}`)],
        ['edit account', me.put(`/budget/accounts/${theirs.account.id}`, { kind: 'bank', name: 'HIJACK', balance: 0 })],
        ['delete account', me.del(`/budget/accounts/${theirs.account.id}`)],
        // Goals
        ['edit goal', me.put(`/goals/${theirs.goal.id}`, goalBody)],
        ['close goal', me.post(`/goals/${theirs.goal.id}/close`)],
        ['reopen goal', me.post(`/goals/${theirs.goal.id}/reopen`)],
        ['pause goal', me.patch(`/goals/${theirs.goal.id}/enabled`, { enabled: false })],
        ['delete goal', me.del(`/goals/${theirs.goal.id}`)],
        ['reorder goals', me.put('/goals/order', { ids: [theirs.goal.id, mine.goal.id] })],
        // Manual investments and liabilities
        ['edit investment', me.put(`/investments/manual/${theirs.investment.id}`, { name: 'HIJACK', assetType: 'Gold', currentValue: 1 })],
        ['delete investment', me.del(`/investments/manual/${theirs.investment.id}`)],
        ['edit liability', me.put(`/liabilities/manual/${theirs.liability.id}`, { name: 'HIJACK', kind: 'loan', amount: 1 })],
        ['delete liability', me.del(`/liabilities/manual/${theirs.liability.id}`)],
        ['edit their loan details', me.put('/liabilities/edits', { key: `manual:${theirs.liability.id}`, loanAmount: 1, interestRate: 1 })],
        // Reward points
        ['edit reward program', me.put(`/rewards/${theirs.reward.id}`, { name: 'HIJACK', points: 1 })],
        ['add reward entry', me.post(`/rewards/${theirs.reward.id}/entries`, { date: `${MONTH}-11`, points: 5 })],
        ['delete reward program', me.del(`/rewards/${theirs.reward.id}`)],
      ];
      for (const [what, attempt] of attempts) {
        const res = await attempt;
        expect(res.status, `${what}: ${JSON.stringify(res.body)}`).toBe(404);
      }
      // A transaction in my own category cannot be filed under their line either.
      const crossLine = await me.post('/budget/transactions', { ...txnBody, categoryId: mine.category.id, itemId: theirs.item.id });
      expect(crossLine.status).toBe(400);
      // A goal of mine that names their Budget line or their debt gets nothing from them.
      const linked = await me.post('/goals', {
        name: 'Borrowed link', kind: 'payoff', targetDate: '2031-01-01', budgetItemIds: [theirs.item.id],
        liabilities: [{ key: `manual:${theirs.liability.id}`, name: 'x', kind: 'loan' }],
      });
      expect(linked.status).toBe(400);
      expect(linked.body.error.code).toBe('nothing_to_pay');

      // Nothing of theirs moved, and nothing of theirs showed up on my side.
      expect(await everything(victim)).toBe(before);
      expect(await everything(me)).not.toContain(theirs.tag);
    }
  });

  it('the assistant’s tools reach only the asking person’s data', async () => {
    const { a, b, chat } = await world();
    const owner = await fill(a, 'OWNERDATA');
    const guest = await fill(b, 'GUESTDATA');
    expect((await b.put('/settings/assistant', { apiKey: KEY })).status).toBe(200);
    const before = await everything(a);

    const read = await chat(b, [
      tool('t1', 'get_budget', { month: MONTH }), tool('t2', 'list_transactions', { month: MONTH }), tool('t3', 'get_overview', {}),
    ]);
    expect(read.results).toHaveLength(3);
    expect(read.results.every((r) => !r.is_error)).toBe(true);
    expect(JSON.stringify(read.results)).toContain('GUESTDATA lunch');
    expect(JSON.stringify(read.body)).not.toContain('OWNERDATA');

    const write = await chat(b, [
      tool('t1', 'update_transaction', { id: owner.txn.id, amount: 1, description: 'HIJACK' }),
      tool('t2', 'delete_transaction', { id: owner.txn.id }),
      tool('t3', 'set_account_balance', { account_id: owner.account.id, balance: 0 }),
      tool('t4', 'add_budget_line', { category_id: owner.category.id, name: 'HIJACK', planned: 1 }),
      tool('t5', 'add_transaction', { account: { kind: 'cash', name: 'Cash' }, date: `${MONTH}-12`, amount: 5, category_id: owner.category.id }),
      tool('t6', 'add_transaction', { account: { kind: 'cash', name: 'Cash' }, date: `${MONTH}-12`, amount: 5, category_id: guest.category.id, line_id: owner.item.id }),
      tool('t7', 'update_transaction', { id: guest.txn.id, category_id: owner.category.id }),
    ]);
    expect(write.results).toHaveLength(7);
    expect(write.results.map((r) => r.is_error)).toEqual(Array(7).fill(true));
    expect(write.body.changes).toEqual([]);
    expect(JSON.stringify(write.body)).not.toContain('OWNERDATA');
    expect(await everything(a)).toBe(before);
    expect(await everything(b)).not.toContain('HIJACK');
  });

  it('an Undo from one person’s chat cannot be replayed by another', async () => {
    const { a, b, chat } = await world();
    const owner = await fill(a, 'OWNERDATA');
    await fill(b, 'GUESTDATA');
    expect((await a.put('/settings/assistant', { apiKey: KEY })).status).toBe(200);

    // The owner's assistant adds, changes and deletes; each change carries the call that undoes it.
    const added = await chat(a, [tool('t1', 'add_transaction', { account: { kind: 'cash', name: 'Cash' }, date: `${MONTH}-12`, amount: 75, category_id: owner.category.id, description: 'OWNERDATA tea' })]);
    const changed = await chat(a, [
      tool('t1', 'update_transaction', { id: owner.txn.id, amount: 999 }),
      tool('t2', 'set_account_balance', { account_id: owner.account.id, balance: 4321 }),
      tool('t3', 'add_budget_line', { category_id: owner.category.id, name: 'OWNERDATA new line', planned: 10 }),
    ]);
    const undos = [...added.body.changes, ...changed.body.changes].map((c) => c.undo);
    expect(undos.map((u) => u.method)).toEqual(['DELETE', 'PUT', 'PUT', 'DELETE']);
    const before = await everything(a);

    // The guest replays every one of them: none applies.
    for (const u of undos) {
      const res = u.method === 'DELETE' ? await b.del(u.path) : await b.put(u.path, u.body);
      expect(res.status, `${u.method} ${u.path}`).toBe(404);
    }
    expect(await everything(a)).toBe(before);
    // For the owner the same Undo calls work.
    for (const u of undos) {
      const res = u.method === 'DELETE' ? await a.del(u.path) : await a.put(u.path, u.body);
      expect([200, 204], `${u.method} ${u.path}`).toContain(res.status);
    }

    // A delete's Undo re-creates the entry; replayed by the guest it would land in the owner's category, so it is refused.
    const deleted = await chat(a, [tool('t1', 'delete_transaction', { id: owner.txn.id })]);
    const redo = deleted.body.changes[0].undo;
    expect(redo).toMatchObject({ method: 'POST', path: '/budget/transactions' });
    expect((await b.post(redo.path, redo.body)).status).toBe(404);
    expect(await everything(b)).not.toContain('OWNERDATA');

    // For the owner it works.
    expect((await a.post(redo.path, redo.body)).status).toBe(201);
  });

  it('the privacy policy and support page are public, and consent given at sign-up is kept and exported', async () => {
    const { b, app } = await world();
    for (const path of ['/api/legal/privacy', '/api/legal/support']) {
      const page = await request(app).get(path);
      expect(page.status).toBe(200);
      expect(page.text).toContain('PaisaTrack');
    }
    expect((await request(app).get('/api/legal/privacy')).text).toMatch(/not a SEBI-registered investment adviser/);
    expect(JSON.parse((await b.get('/account/export')).body.settings['consent:privacy']).policy).toBe('2026-11-19');
  });

  it('download my data holds only my records, and deleting my account removes it but never the owner’s', async () => {
    const { a, b } = await world({ ANTHROPIC_API_KEY: KEY });
    expect((await a.post('/budget/accounts', { kind: 'bank', name: 'OWNERBANK', balance: 1 })).status).toBe(201);
    expect((await b.post('/budget/accounts', { kind: 'bank', name: 'GUESTBANK', balance: 2 })).status).toBe(201);
    await b.put('/settings/assistant', { notes: 'GUESTNOTE', apiKey: `${KEY}zzzz` });

    const exported = await b.get('/account/export');
    expect(exported.status).toBe(200);
    const text = JSON.stringify(exported.body);
    expect(text).toContain('GUESTBANK');
    expect(text).toContain('GUESTNOTE');
    expect(text).not.toContain('OWNERBANK');
    expect(text).not.toContain('zzzz'); // never the API key

    expect((await b.post('/auth/delete-account', {})).status).toBe(400);
    expect((await a.post('/auth/delete-account', { confirm: 'DELETE' })).status).toBe(409);
    const gone = await b.post('/auth/delete-account', { confirm: 'DELETE' });
    expect(gone.status).toBe(200);
    expect(gone.body.authenticated).toBe(false);
    expect((await b.get('/budget/accounts')).status).toBe(401);
    expect(JSON.stringify((await a.get('/account/export')).body)).toContain('OWNERBANK');
  });

  it('a bank balance alone gives the guest a net worth, apart from the owner’s', async () => {
    const { b } = await world();
    expect((await b.get('/dashboard/summary')).body.available).toBe(false);
    expect((await b.post('/budget/accounts', { kind: 'bank', name: 'ICICI Bank', balance: 50000 })).status).toBe(201);
    const res = await b.get('/dashboard/summary');
    expect(res.body.available).toBe(true);
    expect(res.body.summary.accounts).toEqual({ count: 1, total: 50000 });
    expect(res.body.summary.netWorth.value).toBe(50000);
  });

  it('settings, notes, saved keys and hidden holdings are each person’s own', async () => {
    const { a, b } = await world({ ANTHROPIC_API_KEY: KEY });
    // One key for every account: the guest uses the owner's, but sees none of it.
    expect((await a.get('/settings/assistant')).body.apiKey).toEqual({ configured: true, source: 'environment', last4: '1234' });
    expect((await b.get('/settings/assistant')).body.apiKey).toEqual({ configured: true, source: 'shared', last4: null });

    await a.put('/settings/assistant', { notes: 'OWNERDATA Anjith = Anju', model: 'claude-haiku-5-5', provider: 'gemini' });
    await b.put('/settings/assistant', { notes: 'GUESTDATA Ravi = landlord', apiKey: `${KEY}zzzz` });
    await a.post('/portfolio/hidden', { name: 'OWNERDATA fund', broker: null });
    await a.put('/liabilities/status', { key: 'manual:OWNERDATA', status: 'closed' });
    await a.post('/portfolio/asset-types/rename', { from: 'Gold', to: 'OWNERDATA metals' });

    const sa = (await a.get('/settings/assistant')).body;
    const sb = (await b.get('/settings/assistant')).body;
    expect(sa).toMatchObject({ notes: 'OWNERDATA Anjith = Anju', model: 'claude-haiku-5-5', provider: 'gemini', apiKey: { source: 'environment' } });
    expect(sb).toMatchObject({ notes: 'GUESTDATA Ravi = landlord', model: 'claude-opus-5-5', provider: 'anthropic', apiKey: { source: 'settings', last4: 'zzzz' } });
    expect((await a.get('/portfolio/hidden')).body.hidden).toHaveLength(1);
    expect((await b.get('/portfolio/hidden')).body.hidden).toEqual([]);
    expect(await everything(b)).not.toContain('OWNERDATA');

    // Removing a key removes only your own.
    await b.put('/settings/assistant', { apiKey: null });
    expect((await a.get('/settings/assistant')).body.apiKey.configured).toBe(true);
  });

  it('INDmoney and Upstox are for the owner only, and a new person starts with nothing synced', async () => {
    const { a, b } = await world();
    const ownerOnly: [string, () => Promise<request.Response>][] = [
      ['GET /connections/indmoney', () => b.get('/connections/indmoney')],
      ['POST /connections/indmoney/test', () => b.post('/connections/indmoney/test')],
      ['POST /connections/indmoney/authorize', () => b.post('/connections/indmoney/authorize')],
      ['GET /connections/indmoney/callback', () => b.get('/connections/indmoney/callback?code=x&state=y')],
      ['POST /connections/indmoney/disconnect', () => b.post('/connections/indmoney/disconnect')],
      ['GET /connections/upstox', () => b.get('/connections/upstox')],
      ['POST /connections/upstox/sync-once', () => b.post('/connections/upstox/sync-once')],
      ['POST /connections/upstox/test', () => b.post('/connections/upstox/test')],
      ['POST /sync/refresh', () => b.post('/sync/refresh')],
    ];
    for (const [what, attempt] of ownerOnly) {
      const res = await attempt();
      expect(res.status, what).toBe(403);
      expect(res.body.error.code, what).toBe('owner_only');
    }

    // The owner syncs; the guest still has nothing from it.
    expect((await a.post('/sync/refresh')).body.ok).toBe(true);
    expect((await a.get('/connections/indmoney')).status).toBe(200);
    expect((await a.get('/connections/upstox')).status).toBe(200);
    const ownerHoldings = (await a.get('/portfolio/holdings')).body;
    expect(ownerHoldings.available).toBe(true);
    expect(ownerHoldings.holdings.length).toBeGreaterThan(0);

    expect((await b.get('/dashboard/summary')).body).toMatchObject({ available: false, reason: 'Nothing here yet. Add an investment or a debt to get started.' });
    expect((await b.get('/portfolio/holdings')).body).toMatchObject({ available: false, holdings: [] });
    expect((await b.get('/portfolio/allocation')).body.allocation).toEqual([]);
    expect((await b.get('/portfolio/liabilities')).body).toMatchObject({ available: false, items: [] });
    expect((await b.get('/portfolio/performance')).body.points).toEqual([]);
    expect((await b.get('/goals')).body).toMatchObject({ goals: [], availableHoldings: [], availableAssetTypes: [], availableLiabilities: [] });
    // The guest's Budget starts with Cash alone, not the owner's synced bank accounts and cards.
    const budget = (await b.get(`/budget?month=${MONTH}`)).body;
    expect(budget.accounts.map((x: { name: string }) => x.name)).toEqual(['Cash']);
    expect(budget.savings.latestTotal ?? null).toBeNull();

    // With no synced data the guest can still use Budget, goals, investments and liabilities end to end.
    const own = await fill(b, 'GUESTDATA');
    expect((await b.get('/dashboard/summary')).body).toMatchObject({ available: true, summary: { totalCurrentValue: 60000 } });
    expect((await b.get('/portfolio/holdings')).body.holdings).toHaveLength(1);
    expect((await b.get('/goals')).body.goals[0]).toMatchObject({ id: own.goal.id, currentAmount: 60000 });
    // And the owner's totals did not pick up the guest's gold.
    expect(JSON.stringify((await a.get('/portfolio/holdings')).body)).not.toContain('GUESTDATA');
  });
});
