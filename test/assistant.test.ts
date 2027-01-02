import Anthropic from '@anthropic-ai/sdk';
import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { MockSource } from '../src/mcp/mockSource.js';
import { MemoryRepository } from '../src/repositories/memoryRepository.js';
import type { CreateMessage } from '../src/services/assistant.js';
import { UpstoxClient } from '../src/upstox/client.js';

type Params = Parameters<CreateMessage>[0];
type Block = Anthropic.Beta.BetaContentBlock;

/** A fake Claude that plays back scripted turns and records each request. */
function scripted(turns: { stop: Anthropic.Beta.BetaMessage['stop_reason']; content: Block[] }[]) {
  const calls: Params[] = [];
  const create: CreateMessage = async (params) => {
    // Copy what was sent at this moment (the route keeps appending to the same array).
    calls.push(JSON.parse(JSON.stringify(params)));
    const turn = turns.shift();
    if (!turn) throw new Error('No more scripted turns');
    return { id: `msg_${calls.length}`, type: 'message', role: 'assistant', model: params.model, content: turn.content, stop_reason: turn.stop } as unknown as Anthropic.Beta.BetaMessage;
  };
  return { create, calls };
}
const tool = (id: string, name: string, input: unknown) => ({ type: 'tool_use', id, name, input }) as unknown as Block;
const text = (t: string) => ({ type: 'text', text: t, citations: null }) as unknown as Block;

async function setup(opts: { env?: NodeJS.ProcessEnv; create?: CreateMessage } = {}) {
  const repo = new MemoryRepository();
  const fx = { usdInr: async () => ({ rate: 94, asOf: '2026-11-07T00:00:00.000Z' }), inrRates: async () => ({ rates: { INR: 1, USD: 94, EUR: 100 }, asOf: '2026-11-07T00:00:00.000Z' }) };
  const { app } = createApp(loadConfig({ INDMONEY_MODE: 'mock' } as NodeJS.ProcessEnv), repo, new MockSource(), {
    upstox: new UpstoxClient(undefined), fx, env: opts.env ?? {},
    assistantClient: () => opts.create ?? (async () => { throw new Error('not scripted'); }),
  });
  const food = (await request(app).post('/api/budget/categories').send({ name: 'Daily Living', kind: 'expense' })).body;
  const eatingOut = (await request(app).post('/api/budget/items').send({ categoryId: food.id, name: 'Eating out', planned: 2000, fromMonth: '2026-01' })).body;
  const union = (await request(app).post('/api/budget/accounts').send({ kind: 'bank', name: 'Union Bank Of India', balance: 2877 })).body;
  return { app, repo, food, eatingOut, union };
}
const KEY = 'sk-ant-api03-abcdefghijklmnopqrstuvwxyz1234';

describe('assistant settings', () => {
  it('keeps the API key write-only, validates it, and stores the model and notes', async () => {
    const { app } = await setup();
    let s = (await request(app).get('/api/settings/assistant')).body;
    expect(s).toMatchObject({ apiKey: { configured: false, source: null, last4: null }, model: 'claude-opus-5-5', notes: '' });
    expect(s.models.map((m: { id: string }) => m.id)).toEqual(['claude-opus-5-5', 'claude-sonnet-5-5', 'claude-haiku-5-5']);

    expect((await request(app).put('/api/settings/assistant').send({ apiKey: 'hello' })).status).toBe(400);
    expect((await request(app).put('/api/settings/assistant').send({ model: 'gpt-4' })).status).toBe(400);

    const put = await request(app).put('/api/settings/assistant').send({ apiKey: KEY, model: 'claude-sonnet-5-5', notes: '  Anjith = Anju  ' });
    expect(put.body).toMatchObject({ apiKey: { configured: true, source: 'settings', last4: '1234' }, model: 'claude-sonnet-5-5', notes: 'Anjith = Anju' });
    expect(JSON.stringify(put.body)).not.toContain(KEY);
    s = (await request(app).get('/api/settings/assistant')).body;
    expect(JSON.stringify(s)).not.toContain(KEY);

    // Changing only the notes leaves the key alone; null removes it.
    await request(app).put('/api/settings/assistant').send({ notes: 'x' });
    expect((await request(app).get('/api/settings/assistant')).body.apiKey.configured).toBe(true);
    s = (await request(app).put('/api/settings/assistant').send({ apiKey: null })).body;
    expect(s.apiKey).toEqual({ configured: false, source: null, last4: null });
  });

  it('falls back to ANTHROPIC_API_KEY from the environment', async () => {
    const { app } = await setup({ env: { ANTHROPIC_API_KEY: KEY } });
    expect((await request(app).get('/api/settings/assistant')).body.apiKey).toEqual({ configured: true, source: 'environment', last4: '1234' });
  });
});

describe('assistant chat', () => {
  it('says Rupa isn’t set up when the server has no key', async () => {
    const { app } = await setup();
    const res = await request(app).post('/api/assistant/chat').send({ messages: [{ role: 'user', content: 'hi' }] });
    expect(res.status).toBe(409);
    expect(res.body.error.code).toBe('no_api_key');
  });

  it('reads the budget, records entries with undo, and reports tool errors back to Claude', async () => {
    const holder: { create?: CreateMessage } = {};
    const { app, food, eatingOut, union } = await setup({ env: { ANTHROPIC_API_KEY: KEY }, create: (p) => holder.create!(p) });
    await request(app).put('/api/settings/assistant').send({ notes: 'Tealeaf is a cafe' });
    const fake = scripted([
      { stop: 'tool_use', content: [tool('t1', 'get_budget', { month: '2026-11' })] },
      {
        stop: 'tool_use',
        content: [
          text('Recording both.'),
          tool('t2', 'add_transaction', { date: '2026-11-14', amount: 320, category_id: food.id, line_id: eatingOut.id, account: { kind: 'bank', name: 'Union Bank Of India' }, description: 'Tealeaf' }),
          tool('t3', 'add_transaction', { date: '2026-11-14', amount: 354, category_id: food.id, line_id: 9999, account: { kind: 'bank', name: 'Union Bank Of India' }, description: 'Food' }),
        ],
      },
      { stop: 'tool_use', content: [tool('t4', 'add_transaction', { date: '2026-11-14', amount: 354, category_id: food.id, line_id: eatingOut.id, account: { kind: 'bank', name: 'Union Bank Of India' }, description: 'Food' })] },
      { stop: 'end_turn', content: [text('Added ₹320 and ₹354 to Eating out from Union Bank.')] },
    ]);
    holder.create = fake.create;

    const res = await request(app).post('/api/assistant/chat').send({ messages: [{ role: 'user', content: '320 tealeaf and 354 food, union bank' }] });
    expect(res.status).toBe(200);
    expect(res.body.reply).toBe('Added ₹320 and ₹354 to Eating out from Union Bank.');
    expect(res.body.changes.map((c: { summary: string }) => c.summary)).toEqual([
      'Added ₹320 · Daily Living → Eating out · Union Bank Of India · 2026-11-14',
      'Added ₹354 · Daily Living → Eating out · Union Bank Of India · 2026-11-14',
    ]);
    // user, assistant, tool results, assistant, tool results, assistant, tool results, assistant
    expect(res.body.messages.map((m: { role: string }) => m.role)).toEqual(['user', 'assistant', 'user', 'assistant', 'user', 'assistant', 'user', 'assistant']);

    // What Claude was sent: the model, fallbacks, effort, today's date and the notes, and the budget it asked for.
    const first = fake.calls[0];
    expect(first).toMatchObject({ model: 'claude-opus-5-5', fallbacks: 'default', betas: ['thinking-binding-controls-2026-08-01', 'server-side-fallback-2026-07-01'], thinking: { type: 'adaptive', block_binding: { prefix_mismatch_behavior: 'drop_block' } }, output_config: { effort: 'medium' } });
    expect(JSON.stringify(first.system)).toContain('Tealeaf is a cafe');
    const budgetResult = JSON.parse((fake.calls[1].messages[2].content as { content: string }[])[0].content);
    expect(budgetResult.accounts).toEqual([expect.objectContaining({ id: union.id, name: 'Union Bank Of India', balance: 2877 })]);
    expect(budgetResult.categories[0].lines[0]).toMatchObject({ id: eatingOut.id, name: 'Eating out', planned: 2000, recorded: 0 });
    // The bad line came back as an error for Claude to fix, in the same message as the good result.
    const results = fake.calls[2].messages[4].content as { tool_use_id: string; is_error?: boolean; content: string }[];
    expect(results.map((r) => [r.tool_use_id, r.is_error ?? false])).toEqual([['t2', false], ['t3', true]]);
    expect(results[1].content).toBe('That line is not in this category');

    // The account balance follows the new spending; undo removes an entry.
    let b = (await request(app).get('/api/budget?month=2026-11')).body;
    expect(b.accounts[0].balance).toBe(2203);
    const undo = res.body.changes[0].undo;
    expect(undo).toMatchObject({ method: 'DELETE' });
    expect((await request(app).delete(`/api${undo.path}`)).status).toBe(204);
    b = (await request(app).get('/api/budget?month=2026-11')).body;
    expect(b.transactions.map((t: { description: string }) => t.description)).toEqual(['Food']);
  });

  it('edits and deletes with undo that puts things back, and sets balances', async () => {
    const holder: { create?: CreateMessage } = {};
    const { app, food, eatingOut, union } = await setup({ env: { ANTHROPIC_API_KEY: KEY }, create: (p) => holder.create!(p) });
    const t = (await request(app).post('/api/budget/transactions').send({ date: '2026-11-13', amount: 200, categoryId: food.id, itemId: eatingOut.id, account: { kind: 'cash', name: 'Cash' }, description: 'Food' })).body;
    await request(app).put('/api/settings/assistant').send({ model: 'claude-haiku-5-5' });
    const fake = scripted([
      {
        stop: 'tool_use',
        content: [
          tool('a', 'update_transaction', { id: t.id, amount: 250, description: 'Lunch' }),
          tool('b', 'set_account_balance', { account_id: union.id, balance: 3000 }),
        ],
      },
      { stop: 'end_turn', content: [text('Done.')] },
    ]);
    holder.create = fake.create;
    const res = await request(app).post('/api/assistant/chat').send({ messages: [{ role: 'user', content: 'that 200 food was 250 lunch; union has 3000' }] });
    expect(fake.calls[0].model).toBe('claude-haiku-5-5');
    expect(fake.calls[0]).not.toHaveProperty('fallbacks');
    // Haiku has no server-side fallback, but still drops thinking it can't verify instead of failing.
    expect(fake.calls[0].betas).toEqual(['thinking-binding-controls-2026-08-01']);
    expect(res.body.changes.map((c: { summary: string }) => c.summary)).toEqual([
      'Changed to ₹250 · Daily Living → Eating out · Cash · 2026-11-13',
      'Union Bank Of India balance set to ₹3,000',
    ]);
    const [edit, bal] = res.body.changes;
    await request(app).put(`/api${edit.undo.path}`).send(edit.undo.body);
    await request(app).put(`/api${bal.undo.path}`).send(bal.undo.body);
    const b = (await request(app).get('/api/budget?month=2026-11')).body;
    expect(b.transactions[0]).toMatchObject({ id: t.id, amount: 200, account: { kind: 'cash', name: 'Cash' }, description: 'Food' });
    expect(b.accounts[0].balance).toBe(2877);

    holder.create = scripted([
      { stop: 'tool_use', content: [tool('c', 'delete_transaction', { id: t.id })] },
      { stop: 'end_turn', content: [text('Deleted.')] },
    ]).create;
    const del = await request(app).post('/api/assistant/chat').send({ messages: [...res.body.messages, { role: 'user', content: 'yes delete it' }] });
    expect((await request(app).get('/api/budget?month=2026-11')).body.transactions).toEqual([]);
    const u = del.body.changes[0].undo;
    expect(u.method).toBe('POST');
    await request(app).post(`/api${u.path}`).send(u.body);
    expect((await request(app).get('/api/budget?month=2026-11')).body.transactions[0]).toMatchObject({ amount: 200, description: 'Food' });
  });

  it('changes the plan from a month onwards with undo, leaving earlier months as they were', async () => {
    const holder: { create?: CreateMessage } = {};
    const { app, food, eatingOut } = await setup({ env: { ANTHROPIC_API_KEY: KEY }, create: (p) => holder.create!(p) });
    holder.create = scripted([
      {
        stop: 'tool_use',
        content: [
          tool('a', 'change_budget_line', { line_id: eatingOut.id, from_month: '2030-01', planned: 3000 }),
          tool('b', 'add_budget_line', { category_id: food.id, name: 'Gym', planned: 2500, from_month: '2030-02' }),
        ],
      },
      { stop: 'end_turn', content: [text('Done.')] },
    ]).create;
    const res = await request(app).post('/api/assistant/chat').send({ messages: [{ role: 'user', content: 'from jan 2030 eating out is 3000, and add gym 2500 from feb' }] });
    expect(res.body.changes.map((c: { summary: string }) => c.summary)).toEqual([
      '“Eating out” planned at ₹3,000 a month from 2030-01',
      'Added budget line “Gym” (₹2,500 a month from 2030-02)',
    ]);
    const line = async (m: string, name: string) =>
      (await request(app).get(`/api/budget?month=${m}`)).body.categories[0].items.find((i: { name: string }) => i.name === name);
    expect((await line('2029-12', 'Eating out')).planned).toBe(2000);
    expect((await line('2030-01', 'Eating out')).planned).toBe(3000);
    expect(await line('2030-01', 'Gym')).toBeUndefined();
    expect((await line('2030-02', 'Gym')).planned).toBe(2500);

    const [change, add] = res.body.changes;
    await request(app).put(`/api${change.undo.path}`).send(change.undo.body);
    expect((await request(app).delete(`/api${add.undo.path}`)).status).toBe(204);
    expect((await line('2030-01', 'Eating out')).planned).toBe(2000);
    expect(await line('2030-02', 'Gym')).toBeUndefined();
  });

  it('records a card bill paid from the bank as one transfer, with undo', async () => {
    const holder: { create?: CreateMessage } = {};
    const { app } = await setup({ env: { ANTHROPIC_API_KEY: KEY }, create: (p) => holder.create!(p) });
    await request(app).post('/api/budget/accounts').send({ kind: 'bank', name: 'Union Bank Of India', balance: 5000 });
    await request(app).post('/api/budget/accounts').send({ kind: 'credit_card', name: 'Atlas', balance: 1500 });
    holder.create = scripted([
      // Rupa's casing and spacing differ from the account's; the saved transfer uses the account's own name.
      { stop: 'tool_use', content: [tool('a', 'add_transfer', { date: '2026-11-14', amount: 1500, from_account: { kind: 'bank', name: 'union bank  of india' }, to_account: { kind: 'credit_card', name: 'Atlas' }, note: 'Card bill' })] },
      { stop: 'end_turn', content: [text('Recorded.')] },
    ]).create;
    const res = await request(app).post('/api/assistant/chat').send({ messages: [{ role: 'user', content: 'paid atlas bill 1500 from union bank' }] });
    expect(res.body.changes.map((c: { summary: string }) => c.summary)).toEqual(['Moved ₹1,500 from Union Bank Of India to Atlas · 2026-11-14']);
    let b = (await request(app).get('/api/budget?month=2026-11')).body;
    expect(b.transfers).toHaveLength(1);
    expect(b.transactions).toEqual([]);
    expect((await request(app).delete(`/api${res.body.changes[0].undo.path}`)).status).toBe(204);
    b = (await request(app).get('/api/budget?month=2026-11')).body;
    expect(b.transfers).toEqual([]);
  });

  it('refuses a transfer to an account that does not exist, and tells Rupa the real names', async () => {
    const holder: { create?: CreateMessage } = {};
    const { app } = await setup({ env: { ANTHROPIC_API_KEY: KEY }, create: (p) => holder.create!(p) });
    await request(app).post('/api/budget/accounts').send({ kind: 'bank', name: 'HDFC Bank', balance: 90000 });
    await request(app).post('/api/budget/accounts').send({ kind: 'credit_card', name: 'HDFC Regalia Gold Credit Card', balance: 26232 });
    const fake = scripted([
      // An old name from the notes: refused.
      { stop: 'tool_use', content: [tool('a', 'add_transfer', { date: '2026-11-14', amount: 26232, from_account: { kind: 'bank', name: 'HDFC Bank' }, to_account: { kind: 'credit_card', name: 'HDFC Regalia •• 1387' } })] },
      { stop: 'tool_use', content: [tool('b', 'add_transfer', { date: '2026-11-14', amount: 26232, from_account: { kind: 'bank', name: 'HDFC Bank' }, to_account: { kind: 'credit_card', name: 'HDFC Regalia Gold Credit Card' } })] },
      { stop: 'end_turn', content: [text('Paid.')] },
    ]);
    holder.create = fake.create;
    const res = await request(app).post('/api/assistant/chat').send({ messages: [{ role: 'user', content: 'paid regalia bill 26232 from hdfc' }] });
    const refusal = JSON.stringify(fake.calls[1]);
    expect(refusal).toContain('No account named \\"HDFC Regalia •• 1387\\"');
    expect(refusal).toContain('HDFC Regalia Gold Credit Card (credit_card)');
    expect(res.body.changes.map((c: { summary: string }) => c.summary)).toEqual(['Moved ₹26,232 from HDFC Bank to HDFC Regalia Gold Credit Card · 2026-11-14']);
    const card = (await request(app).get('/api/budget?month=2026-11')).body.accounts.find((a: { name: string }) => a.name === 'HDFC Regalia Gold Credit Card');
    expect(card.balance).toBe(0);
  });

  it('reads every holding, synced and hand-added, and can narrow them to one asset type', async () => {
    const holder: { create?: CreateMessage } = {};
    const { app } = await setup({ env: { ANTHROPIC_API_KEY: KEY }, create: (p) => holder.create!(p) });
    await request(app).post('/api/sync/refresh');
    await request(app).post('/api/investments/manual').send({ name: 'PPF', assetType: 'PPF', currentValue: 250000, investedAmount: 200000 });
    const fake = scripted([
      { stop: 'tool_use', content: [tool('a', 'get_holdings', {}), tool('b', 'get_holdings', { asset_type: 'ppf' })] },
      { stop: 'end_turn', content: [text('Here is your portfolio.')] },
    ]);
    holder.create = fake.create;
    await request(app).post('/api/assistant/chat').send({ messages: [{ role: 'user', content: 'what do I hold?' }] });
    const results = fake.calls[1].messages.at(-1)!.content as { tool_use_id: string; is_error?: boolean; content: string }[];
    const all = JSON.parse(results[0].content);
    expect(results[0].is_error ?? false).toBe(false);
    expect(all.holdings.length).toBeGreaterThan(1);
    expect(all.holdings.map((h: { name: string }) => h.name)).toContain('PPF');
    expect(all.holdings.find((h: { name: string }) => h.name === 'PPF')).toMatchObject({ source: 'manual', invested: 200000, current: 250000, gain: 50000 });
    expect(all.totals.holdings).toBe(all.holdings.length);
    // Largest first.
    const values = all.holdings.map((h: { current: number | null }) => h.current ?? 0);
    expect([...values].sort((x: number, y: number) => y - x)).toEqual(values);
    const ppf = JSON.parse(results[1].content);
    expect(ppf).toMatchObject({ filter: 'ppf', matching: 1 });
    expect(ppf.holdings.map((h: { name: string }) => h.name)).toEqual(['PPF']);
  });

  it('gives get_overview and get_holdings the same figures in one turn, and fresh ones after a change', async () => {
    const holder: { create?: CreateMessage } = {};
    const { app } = await setup({ env: { ANTHROPIC_API_KEY: KEY }, create: (p) => holder.create!(p) });
    await request(app).post('/api/sync/refresh');
    const fake = scripted([
      { stop: 'tool_use', content: [tool('a', 'get_overview', {}), tool('b', 'get_holdings', {})] },
      { stop: 'tool_use', content: [tool('c', 'add_investment', { name: 'Fresh PPF', asset_type: 'PPF', current_value: 100000 }), tool('d', 'get_holdings', { asset_type: 'ppf' })] },
      { stop: 'end_turn', content: [text('Done.')] },
    ]);
    holder.create = fake.create;
    await request(app).post('/api/assistant/chat').send({ messages: [{ role: 'user', content: 'compare' }] });
    const first = fake.calls[1].messages.at(-1)!.content as { content: string }[];
    const overview = JSON.parse(first[0].content);
    const holdings = JSON.parse(first[1].content);
    // Same read: the overview's allocation and the holdings' split are identical, as is the date.
    expect(overview.allocation.map((a: { type: string; value: number }) => [a.type, a.value]))
      .toEqual(holdings.byAssetType.slice(0, overview.allocation.length).map((a: { type: string; value: number }) => [a.type, a.value]));
    expect(overview.figuresAsOf).toBe(holdings.figuresAsOf);
    // After Rupa adds an investment, the next read sees it.
    const second = fake.calls[2].messages.at(-1)!.content as { content: string }[];
    expect(JSON.parse(second[1].content).holdings.map((h: { name: string }) => h.name)).toContain('Fresh PPF');
  });

  it('says plainly when the key is rejected, and rejects a conversation that does not end with you', async () => {
    const create: CreateMessage = async () => { throw new Anthropic.AuthenticationError(401, {}, 'invalid x-api-key', new Headers()); };
    const { app } = await setup({ env: { ANTHROPIC_API_KEY: KEY }, create });
    const res = await request(app).post('/api/assistant/chat').send({ messages: [{ role: 'user', content: 'hi' }] });
    expect(res.status).toBe(400);
    expect(res.body.error.code).toBe('bad_api_key');
    expect((await request(app).post('/api/assistant/chat').send({ messages: [{ role: 'assistant', content: 'hi' }] })).status).toBe(400);
  });
});

/** A fake Gemini API: lists models and plays back scripted generateContent replies, recording each request. */
function fakeGemini(turns: { parts?: Record<string, unknown>[]; finishReason?: string; status?: number; error?: object }[]) {
  const requests: { url: string; headers: Record<string, string>; body: any }[] = [];
  const fetchFn = (async (url: string, init?: RequestInit) => {
    requests.push({ url, headers: init?.headers as Record<string, string>, body: init?.body ? JSON.parse(String(init.body)) : null });
    if (url.includes('/models?')) {
      return new Response(JSON.stringify({ models: [
        { name: 'models/gemini-9-pro', displayName: 'Gemini 9 Pro', supportedGenerationMethods: ['generateContent'] },
        { name: 'models/gemini-9-flash', displayName: 'Gemini 9 Flash', supportedGenerationMethods: ['generateContent'] },
        { name: 'models/gemini-9-flash-image', supportedGenerationMethods: ['generateContent'] },
        { name: 'models/text-embedding-9', supportedGenerationMethods: ['embedContent'] },
      ] }));
    }
    const t = turns.shift()!;
    if (t.status) return new Response(JSON.stringify({ error: t.error }), { status: t.status });
    return new Response(JSON.stringify({ candidates: [{ content: { role: 'model', parts: t.parts }, finishReason: t.finishReason ?? 'STOP' }] }));
  }) as unknown as typeof fetch;
  return { fetchFn, requests };
}
const GKEY = 'AIzaSyTestKey0123456789abcdefghijklmnop';

describe('assistant with Gemini', () => {
  async function geminiSetup(turns: Parameters<typeof fakeGemini>[0]) {
    const g = fakeGemini(turns);
    const repo = new MemoryRepository();
    const fx = { usdInr: async () => ({ rate: 94, asOf: '2026-11-07T00:00:00.000Z' }), inrRates: async () => ({ rates: { INR: 1, USD: 94, EUR: 100 }, asOf: '2026-11-07T00:00:00.000Z' }) };
    const { app } = createApp(loadConfig({ INDMONEY_MODE: 'mock' } as NodeJS.ProcessEnv), repo, new MockSource(), {
      upstox: new UpstoxClient(undefined), fx, env: {}, geminiFetch: g.fetchFn,
    });
    const food = (await request(app).post('/api/budget/categories').send({ name: 'Daily Living', kind: 'expense' })).body;
    const tea = (await request(app).post('/api/budget/items').send({ categoryId: food.id, name: 'Eating out', planned: 2000, fromMonth: '2026-01' })).body;
    await request(app).post('/api/budget/accounts').send({ kind: 'bank', name: 'Union Bank Of India', balance: 2877 });
    return { app, g, food, tea };
  }

  it('saves the Gemini key write-only, lists chat models and picks a flash model', async () => {
    const { app, g } = await geminiSetup([]);
    expect((await request(app).put('/api/settings/assistant').send({ geminiApiKey: 'nope' })).status).toBe(400);
    // Newer Google keys have dots in them.
    expect((await request(app).put('/api/settings/assistant').send({ geminiApiKey: 'AQ.Testabcdefghijklmnopqrstuvwxyz0123456789-_' })).status).toBe(200);
    const s = (await request(app).put('/api/settings/assistant').send({ provider: 'gemini', geminiApiKey: GKEY })).body;
    expect(s).toMatchObject({ provider: 'gemini', gemini: { apiKey: { configured: true, source: 'settings', last4: 'mnop' }, model: null } });
    expect(JSON.stringify(s)).not.toContain(GKEY);
    const m = (await request(app).get('/api/settings/assistant/gemini-models')).body;
    expect(m).toEqual({ models: [{ id: 'gemini-9-pro', label: 'Gemini 9 Pro' }, { id: 'gemini-9-flash', label: 'Gemini 9 Flash' }], model: 'gemini-9-flash' });
    expect(g.requests[0].headers['x-goog-api-key']).toBe(GKEY);
    expect((await request(app).get('/api/settings/assistant')).body.gemini.model).toBe('gemini-9-flash');
  });

  it('records entries through Gemini function calls, keeping its parts unchanged, with undo', async () => {
    const holder = { food: 0, tea: 0 };
    const turns: Parameters<typeof fakeGemini>[0] = [];
    const { app, g, food, tea } = await geminiSetup(turns);
    Object.assign(holder, { food: food.id, tea: tea.id });
    await request(app).put('/api/settings/assistant').send({ provider: 'gemini', geminiApiKey: GKEY, geminiModel: 'gemini-9-flash', notes: 'Tealeaf is a cafe' });
    turns.push(
      { parts: [{ functionCall: { id: 'c1', name: 'get_budget', args: { month: '2026-11' } }, thoughtSignature: 'sig-1' }] },
      { parts: [{ functionCall: { id: 'c2', name: 'add_transaction', args: { date: '2026-11-14', amount: 87, category_id: food.id, line_id: tea.id, account: { kind: 'bank', name: 'Union Bank Of India' }, description: 'Tea' } } }] },
      { parts: [{ text: 'thinking…', thought: true }, { text: 'Added ₹87 for tea from Union Bank.' }] },
    );
    const res = await request(app).post('/api/assistant/chat').send({ provider: 'gemini', messages: [{ role: 'user', parts: [{ text: '87 tea union bank' }] }] });
    expect(res.status).toBe(200);
    expect(res.body).toMatchObject({ provider: 'gemini', reply: 'Added ₹87 for tea from Union Bank.' });
    expect(res.body.changes[0].summary).toBe('Added ₹87 · Daily Living → Eating out · Union Bank Of India · 2026-11-14');
    expect(res.body.messages.map((m: { role: string }) => m.role)).toEqual(['user', 'model', 'user', 'model', 'user', 'model']);

    const gen = g.requests.filter((r) => r.url.includes(':generateContent'));
    expect(gen[0].url).toBe('https://generativelanguage.googleapis.com/v1beta/models/gemini-9-flash:generateContent');
    expect(gen[0].body.systemInstruction.parts[0].text).toContain('Tealeaf is a cafe');
    // JSON Schema is turned into Gemini's Schema: no additionalProperties, nullable instead of type arrays.
    const add = gen[0].body.tools[0].functionDeclarations.find((d: { name: string }) => d.name === 'add_transaction');
    expect(add.parameters.properties.line_id).toEqual({ type: 'INTEGER', nullable: true, description: expect.any(String) });
    expect(add.parameters).not.toHaveProperty('additionalProperties');
    // The model's turn goes back unchanged (thought signature included), answered by id.
    expect(gen[1].body.contents[1]).toEqual({ role: 'model', parts: [{ functionCall: { id: 'c1', name: 'get_budget', args: { month: '2026-11' } }, thoughtSignature: 'sig-1' }] });
    expect(gen[1].body.contents[2].parts[0].functionResponse).toMatchObject({ id: 'c1', name: 'get_budget', response: { result: expect.objectContaining({ month: '2026-11' }) } });

    const b = (await request(app).get('/api/budget?month=2026-11')).body;
    expect(b.transactions[0]).toMatchObject({ amount: 87, description: 'Tea' });
    expect(b.accounts[0].balance).toBe(2790);
  });

  it('explains free-tier limits and a rejected key, and asks for a new chat after switching provider', async () => {
    const { app } = await geminiSetup([
      { status: 429, error: { code: 429, message: 'quota', status: 'RESOURCE_EXHAUSTED' } },
      { status: 400, error: { code: 400, message: 'API key not valid', status: 'INVALID_ARGUMENT', details: [{ reason: 'API_KEY_INVALID' }] } },
    ]);
    await request(app).put('/api/settings/assistant').send({ provider: 'gemini', geminiApiKey: GKEY, geminiModel: 'gemini-9-flash' });
    const send = () => request(app).post('/api/assistant/chat').send({ provider: 'gemini', messages: [{ role: 'user', parts: [{ text: 'hi' }] }] });
    let res = await send();
    expect([res.status, res.body.error.code]).toEqual([429, 'rate_limited']);
    res = await send();
    expect([res.status, res.body.error.code]).toEqual([400, 'bad_api_key']);
    res = await request(app).post('/api/assistant/chat').send({ provider: 'anthropic', messages: [{ role: 'user', content: 'hi' }] });
    expect([res.status, res.body.error.code]).toEqual([409, 'provider_changed']);
  });
});

describe('Gemini model choice and quota messages', () => {
  it('prefers gemini-flash-latest, then the newest plain flash model', async () => {
    const { defaultGeminiModel } = await import('../src/services/gemini.js');
    expect(defaultGeminiModel([{ id: 'gemini-omni-1.2-flash' }, { id: 'gemini-flash-latest' }, { id: 'gemini-3.8-flash' }])).toBe('gemini-flash-latest');
    expect(defaultGeminiModel([{ id: 'gemini-omni-1.2-flash' }, { id: 'gemini-3.8-flash' }, { id: 'gemini-3.5-flash' }])).toBe('gemini-3.8-flash');
  });

  it('says plainly when a model has no free tier', async () => {
    const { geminiProblem } = await import('../src/routes/settings.js');
    const { GeminiError } = await import('../src/services/gemini.js');
    const noFree = geminiProblem(new GeminiError('Quota exceeded for metric: generate_content_free_tier_requests, limit: 0, model: gemini-omni-1.2-flash', 429, 'RESOURCE_EXHAUSTED'));
    expect(noFree.message).toMatch(/isn’t included in Google’s free tier/);
    const busy = geminiProblem(new GeminiError('Quota exceeded for metric: requests per minute, limit: 10', 429, 'RESOURCE_EXHAUSTED'));
    expect(busy.message).toMatch(/limit for now is used up/);
  });
});

describe('dashboard brief', () => {
  const reply = '```json\n{"headline":"Portfolio is steady","progress":["Financial assets are up 16.9%."],"attention":["Eating out is over budget."]}\n```';

  it('writes the brief from the portfolio figures, keeps it, and returns it on later loads', async () => {
    const fake = scripted([{ stop: 'end_turn', content: [text(reply)] }]);
    const { app } = await setup({ env: { ANTHROPIC_API_KEY: KEY }, create: fake.create });
    await request(app).post('/api/sync/refresh');
    expect((await request(app).get('/api/assistant/brief')).body).toEqual({ brief: null });

    const res = await request(app).post('/api/assistant/brief');
    expect(res.status).toBe(200);
    expect(res.body.brief).toMatchObject({
      headline: 'Portfolio is steady', progress: ['Financial assets are up 16.9%.'], attention: ['Eating out is over budget.'], provider: 'anthropic', model: 'claude-opus-5-5',
    });
    // One request, no tools, and the figures (not the key) are what was sent.
    expect(fake.calls).toHaveLength(1);
    expect(fake.calls[0].tools).toBeUndefined();
    const sent = JSON.stringify(fake.calls[0].messages);
    expect(sent).toContain('netWorth');
    expect(sent).toContain('budgetThisMonth');
    expect(sent).not.toContain(KEY);

    expect((await request(app).get('/api/assistant/brief')).body.brief.headline).toBe('Portfolio is steady');
  });

  it('explains what is missing instead of calling the model', async () => {
    const noKey = await setup();
    await request(noKey.app).post('/api/sync/refresh');
    const a = await request(noKey.app).post('/api/assistant/brief');
    expect(a.status).toBe(409);
    expect(a.body.error.code).toBe('no_api_key');

    const fake = scripted([{ stop: 'end_turn', content: [text('Sorry, no JSON here')] }]);
    const { app, union } = await setup({ env: { ANTHROPIC_API_KEY: KEY }, create: fake.create });
    // A bank balance is enough to brief on (it counts as a Savings Accounts holding), so start from nothing at all.
    await request(app).delete(`/api/budget/accounts/${union.id}`);
    const noData = await request(app).post('/api/assistant/brief');
    expect(noData.body.error.code).toBe('no_data');
    expect(fake.calls).toHaveLength(0);

    await request(app).post('/api/sync/refresh');
    const unreadable = await request(app).post('/api/assistant/brief');
    expect(unreadable.status).toBe(502);
    expect((await request(app).get('/api/assistant/brief')).body).toEqual({ brief: null });
  });
});

describe('chat attachments', () => {
  const b64 = (bytes: number[] | string) => Buffer.from(bytes as never).toString('base64');
  const PNG = b64([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3]);
  const PDF = b64('%PDF-1.7\nstatement');
  const send = (app: Parameters<typeof request>[0], attachments: { name: string; data: string }[]) =>
    request(app).post('/api/assistant/chat').send({ messages: [{ role: 'user', content: 'record these' }], attachments });

  it('sends images, PDFs and text to the model, then drops the file data from the saved conversation', async () => {
    const fake = scripted([{ stop: 'end_turn', content: [text('Read them.')] }]);
    const { app } = await setup({ env: { ANTHROPIC_API_KEY: KEY }, create: fake.create });
    const res = await send(app, [{ name: 'bill.png', data: PNG }, { name: 'stmt.pdf', data: PDF }, { name: 'note.txt', data: b64('tea 87') }]);
    expect(res.status).toBe(200);

    const sent = fake.calls[0].messages[0].content as { type: string; text?: string; source?: { media_type: string } }[];
    expect(sent.map((b) => b.type)).toEqual(['text', 'image', 'text', 'document', 'text', 'text']);
    expect(sent[1].source?.media_type).toBe('image/png');
    expect(sent[3].source?.media_type).toBe('application/pdf');
    expect(sent[4].text).toContain('tea 87');
    expect(sent[5].text).toBe('record these');

    // The browser gets the conversation back without the image and PDF bytes; the text file's words stay.
    const back = JSON.stringify(res.body.messages);
    expect(back).not.toContain(PNG);
    expect(back).not.toContain(PDF);
    expect(back).toContain('tea 87');
    expect(back).toContain('no longer attached');
  });

  it('blocks other file types, renamed files and oversized files before calling the model', async () => {
    const fake = scripted([]);
    const { app } = await setup({ env: { ANTHROPIC_API_KEY: KEY }, create: fake.create });
    for (const [file, message] of [
      [{ name: 'macro.xlsm', data: b64('x') }, /Only PNG, JPG, TXT, PDF and DOCX/],
      [{ name: 'run.exe', data: b64('MZ') }, /Only PNG, JPG, TXT, PDF and DOCX/],
      [{ name: 'photo.png', data: PDF }, /isn’t a real PNG/],
      [{ name: 'doc.pdf', data: b64('MZ\u0000\u0000 not a pdf') }, /isn’t a real PDF/],
      [{ name: 'word.docx', data: b64('plain text, not a zip') }, /isn’t a real DOCX/],
      [{ name: 'bin.txt', data: b64([0, 1, 2, 0, 255]) }, /isn’t a real TXT/],
      [{ name: 'big.txt', data: b64('a'.repeat(4 * 1024 * 1024 + 1)) }, /too big/],
    ] as const) {
      const res = await send(app, [file]);
      expect(res.status).toBe(400);
      expect(res.body.error.code).toBe('unsupported_file');
      expect(res.body.error.message).toMatch(message);
    }
    expect(fake.calls).toHaveLength(0);
  });

  it('reads the words out of a Word document', async () => {
    const { docxText } = await import('../src/services/attachments.js');
    // A minimal .docx: one stored (uncompressed) zip entry, word/document.xml.
    const name = Buffer.from('word/document.xml');
    const xml = Buffer.from('<w:document><w:body><w:p><w:r><w:t>Rent 8,450 &amp; tea</w:t></w:r></w:p><w:p><w:r><w:t>Line two</w:t></w:r></w:p></w:body></w:document>');
    const local = Buffer.alloc(30); local.writeUInt32LE(0x04034b50, 0); local.writeUInt32LE(xml.length, 18); local.writeUInt32LE(xml.length, 22); local.writeUInt16LE(name.length, 26);
    const central = Buffer.alloc(46); central.writeUInt32LE(0x02014b50, 0); central.writeUInt32LE(xml.length, 20); central.writeUInt32LE(xml.length, 24); central.writeUInt16LE(name.length, 28);
    const body = Buffer.concat([local, name, xml]);
    const end = Buffer.alloc(22); end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(1, 8); end.writeUInt16LE(1, 10); end.writeUInt32LE(46 + name.length, 12); end.writeUInt32LE(body.length, 16);
    const docx = Buffer.concat([body, central, name, end]);
    expect(docxText(docx)).toBe('Rent 8,450 & tea\nLine two');

    const fake = scripted([{ stop: 'end_turn', content: [text('ok')] }]);
    const { app } = await setup({ env: { ANTHROPIC_API_KEY: KEY }, create: fake.create });
    expect((await send(app, [{ name: 'notes.docx', data: docx.toString('base64') }])).status).toBe(200);
    expect(JSON.stringify(fake.calls[0].messages)).toContain('Rent 8,450 & tea');
  });
});

describe('get_overview', () => {
  it('gives Rupa the goals, debts and portfolio to answer "are we on track" and "any risk"', async () => {
    const fake = scripted([
      { stop: 'tool_use', content: [tool('t1', 'get_overview', {})] },
      { stop: 'end_turn', content: [text('All goals are on track.')] },
    ]);
    const { app } = await setup({ env: { ANTHROPIC_API_KEY: KEY }, create: fake.create });
    await request(app).post('/api/sync/refresh');
    const res = await request(app).post('/api/assistant/chat').send({ messages: [{ role: 'user', content: 'Are we on track with our goals?' }] });
    expect(res.body.reply).toBe('All goals are on track.');
    expect(res.body.changes).toEqual([]);
    const result = (fake.calls[1].messages[2].content as { type: string; content: string; is_error?: boolean }[])[0];
    expect(result.is_error).toBeUndefined();
    const overview = JSON.parse(result.content);
    expect(Object.keys(overview)).toEqual(expect.arrayContaining(['netWorth', 'allocation', 'debts', 'goals', 'budgetThisMonth']));
    expect(fake.calls[0].tools?.map((t) => (t as { name: string }).name)).toContain('get_overview');
  });
});
