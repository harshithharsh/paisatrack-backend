import request from 'supertest';
import { describe, expect, it } from 'vitest';
import { createApp } from '../src/app.js';
import { loadConfig } from '../src/config.js';
import { MockSource } from '../src/mcp/mockSource.js';
import { MemoryRepository } from '../src/repositories/memoryRepository.js';
import { alertQuery, parseAlert, senderOf, textOf } from '../src/services/bankAlerts.js';
import { UpstoxClient } from '../src/upstox/client.js';

// Sample alerts, written for these tests in the usual shapes Indian banks send.
describe('reading bank alerts', () => {
  it('reads a card spend', () => {
    expect(parseAlert('Alert : Update on your HDFC Bank Credit Card', 'Dear Customer, Rs.649.00 has been debited from your HDFC Bank Credit Card ending 1387 towards NETFLIX on 12 Jan, 2027 at 09:14:22.'))
      .toEqual({ direction: 'out', amount: 649, merchant: 'Netflix', last4: '1387', card: true });
  });
  it('reads a UPI payment with the payee name', () => {
    expect(parseAlert('You have done a UPI txn', 'Dear Customer, Rs.2,340.00 has been debited from account **0932 to VPA swiggy.stores@axb (SWIGGY) on 11-01-27. Your UPI transaction reference number is 401234567890.'))
      .toMatchObject({ direction: 'out', amount: 2340, merchant: 'Swiggy', last4: '0932', card: false });
  });
  it('reads money received', () => {
    expect(parseAlert('Credit alert', 'INR 15,000.00 credited to your A/c XX7710 on 09-Jan-27 by UPI from R KUMAR. Avl Bal INR 1,20,000.00'))
      .toMatchObject({ direction: 'in', amount: 15000, merchant: 'R Kumar', last4: '7710' });
  });
  it('reads an auto-debit', () => {
    expect(parseAlert('EMI debited', 'Your a/c no. XXXXXXXX4421 is debited for Rs 10,500.00 on 10-01-2027 towards CAR LOAN EMI.'))
      .toMatchObject({ direction: 'out', amount: 10500, last4: '4421', merchant: 'Car Loan Emi' });
  });
  it('ignores OTPs, reminders and statements', () => {
    expect(parseAlert('OTP for transaction', 'OTP is 482913 for a transaction of Rs 1,200 at AMAZON. Do not share it.')).toBeNull();
    expect(parseAlert('Payment due', 'Your credit card bill of Rs. 12,400 is due on 15-01-2027. Minimum amount due Rs 620.')).toBeNull();
    expect(parseAlert('Your statement', 'Your statement for December is ready.')).toBeNull();
  });
  it('turns HTML mail into text', () => {
    expect(textOf('<html><style>p{}</style><p>Rs.&nbsp;500 debited&nbsp;at <b>ZOMATO</b></p></html>')).toBe('Rs. 500 debited at ZOMATO');
  });
  it('knows only bank, card and UPI senders', () => {
    expect(senderOf('HDFC Bank InstaAlerts <alerts@hdfcbank.net>')).toBe('HDFC Bank');
    expect(senderOf('ICICI <credit_cards@icicibank.com>')).toBe('ICICI Bank');
    expect(senderOf('Friend <friend@gmail.com>')).toBeNull();
    const q = alertQuery(1_800_000_000, ['HDFC Bank']);
    expect(q).toContain('icicibank.com');
    expect(q).not.toContain('hdfcbank');
    expect(q).toContain('after:1800000000');
  });
});

/** A pretend Google: token endpoint, Gmail profile, search and messages. */
function fakeGoogle(messages: { id: string; from: string; subject: string; body: string; at: string }[]) {
  const calls: string[] = [];
  const b64 = (s: string) => Buffer.from(s).toString('base64url');
  const fetchFn = (async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    calls.push(url);
    const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
    if (url.startsWith('https://oauth2.googleapis.com/token')) {
      const form = new URLSearchParams(String(init?.body));
      if (form.get('grant_type') === 'authorization_code') {
        return form.get('code') === 'good' ? json({ access_token: 'a1', refresh_token: 'r1', scope: 'https://www.googleapis.com/auth/gmail.readonly email' }) : json({ error: 'invalid_grant' }, 400);
      }
      return json({ access_token: 'a2' });
    }
    if (url.startsWith('https://oauth2.googleapis.com/revoke')) return json({});
    if (url.endsWith('/users/me/profile')) return json({ emailAddress: 'you@gmail.com' });
    if (url.includes('/users/me/messages?')) return json({ messages: messages.map((m) => ({ id: m.id })) });
    const id = url.match(/messages\/([^?]+)/)?.[1];
    const m = messages.find((x) => x.id === id);
    if (m) return json({ id: m.id, internalDate: String(Date.parse(m.at)), payload: { mimeType: 'text/plain', headers: [{ name: 'From', value: m.from }, { name: 'Subject', value: m.subject }], body: { data: b64(m.body) } } });
    return json({}, 404);
  }) as typeof fetch;
  return { fetchFn, calls };
}

describe('bank alerts API', () => {
  const setup = async (messages: Parameters<typeof fakeGoogle>[0]) => {
    const google = fakeGoogle(messages);
    const repo = new MemoryRepository();
    const config = loadConfig({ INDMONEY_MODE: 'mock', GMAIL_CLIENT_ID: 'cid', GMAIL_CLIENT_SECRET: 'secret', TOKEN_ENCRYPTION_KEY: 'a'.repeat(64), BACKEND_URL: 'http://localhost:4000' } as NodeJS.ProcessEnv);
    const { app } = createApp(config, repo, new MockSource(), { upstox: new UpstoxClient(undefined), today: () => '2027-01-12', gmailFetch: google.fetchFn });
    // A small plan: Subscriptions › Netflix and Debt Repayment › Car EMI.
    const subs = await request(app).post('/api/budget/categories').send({ name: 'Subscriptions', kind: 'expense' });
    await request(app).post('/api/budget/items').send({ categoryId: subs.body.id, name: 'Netflix', planned: 649, fromMonth: '2027-01' });
    const debt = await request(app).post('/api/budget/categories').send({ name: 'Debt Repayment', kind: 'expense' });
    await request(app).post('/api/budget/items').send({ categoryId: debt.body.id, name: 'Car EMI', planned: 10500, fromMonth: '2027-01' });
    return { app, google };
  };
  const alerts = [
    { id: 'm1', from: 'HDFC Bank <alerts@hdfcbank.net>', subject: 'Card alert', body: 'Rs.649.00 has been debited from your HDFC Bank Credit Card ending 1387 towards NETFLIX on 12-01-27.', at: '2027-01-12T03:44:00Z' },
    { id: 'm2', from: 'HDFC Bank <alerts@hdfcbank.net>', subject: 'Card alert (copy)', body: 'Rs.649.00 has been debited from your HDFC Bank Credit Card ending 1387 towards NETFLIX on 12-01-27.', at: '2027-01-12T03:45:00Z' },
    { id: 'm3', from: 'HDFC Bank <alerts@hdfcbank.net>', subject: 'OTP', body: 'OTP 123456 for Rs 100 at AMAZON', at: '2027-01-12T04:00:00Z' },
    { id: 'm4', from: 'Someone <x@gmail.com>', subject: 'Paid', body: 'Rs 500 debited at SHOP', at: '2027-01-12T05:00:00Z' },
  ];

  const connect = async (app: Parameters<typeof request>[0]) => {
    const start = await request(app).post('/api/alerts/gmail/start');
    expect(start.status).toBe(200);
    const url = new URL(start.body.url);
    expect(url.searchParams.get('scope')).toContain('gmail.readonly');
    expect(url.searchParams.get('redirect_uri')).toBe('http://localhost:4000/api/alerts/gmail/callback');
    return url.searchParams.get('state')!;
  };

  it('connects Gmail, reads alerts into suggestions once, and adds one to the budget with Undo', async () => {
    const { app } = await setup(alerts);
    const state = await connect(app);
    // A wrong state is refused; the right one connects and returns to the app.
    expect((await request(app).get(`/api/alerts/gmail/callback?code=good&state=${state}x`)).headers.location).toBe('paisatrack://alerts?gmail=error');
    const state2 = await connect(app);
    const back = await request(app).get(`/api/alerts/gmail/callback?code=good&state=${state2}`);
    expect(back.headers.location).toBe('paisatrack://alerts?gmail=connected');
    // The state works once.
    expect((await request(app).get(`/api/alerts/gmail/callback?code=good&state=${state2}`)).headers.location).toBe('paisatrack://alerts?gmail=error');

    const status = await request(app).get('/api/alerts');
    expect(status.body).toMatchObject({ available: true, connected: true, email: 'you@gmail.com' });

    const list = await request(app).get('/api/alerts/suggestions');
    // The copy, the OTP and the non-bank mail are left out.
    expect(list.body.items).toHaveLength(1);
    const s = list.body.items[0];
    expect(s).toMatchObject({ source: 'HDFC Bank', date: '2027-01-12', direction: 'out', amount: 649, merchant: 'Netflix', last4: '1387' });
    expect(s.options[0].label).toBe('Subscriptions › Netflix');

    const line = s.options[0];
    const added = await request(app).post(`/api/alerts/suggestions/${s.id}/add`).send({ categoryId: line.categoryId, itemId: line.itemId, account: { kind: 'credit_card', name: 'HDFC card ••1387' } });
    expect(added.status).toBe(201);
    expect(added.body.transaction).toMatchObject({ amount: 649, date: '2027-01-12', description: 'Netflix' });
    expect((await request(app).get('/api/alerts/suggestions?refresh=1')).body.items).toHaveLength(0);
    const month = await request(app).get('/api/budget?month=2027-01');
    expect(month.body.transactions.some((t: { id: number }) => t.id === added.body.transaction.id)).toBe(true);

    // Undo puts it back and removes the transaction.
    expect((await request(app).post(`/api/alerts/suggestions/${s.id}/restore`)).status).toBe(204);
    expect((await request(app).get('/api/alerts/suggestions')).body.items).toHaveLength(1);
    const after = await request(app).get('/api/budget?month=2027-01');
    expect(after.body.transactions.some((t: { id: number }) => t.id === added.body.transaction.id)).toBe(false);
  });

  it('marks a matching bill paid, and Undo unmarks it', async () => {
    const { app } = await setup([{ id: 'e1', from: 'HDFC <alerts@hdfcbank.net>', subject: 'Debit', body: 'Your a/c no. XXXX4421 is debited for Rs 10,500.00 on 10-01-2027 towards CAR LOAN EMI.', at: '2027-01-10T01:30:00Z' }]);
    const bill = await request(app).post('/api/recurring').send({ direction: 'out', name: 'Car EMI', amount: 10500, day: 10 });
    const state = await connect(app);
    await request(app).get(`/api/alerts/gmail/callback?code=good&state=${state}`);
    const [s] = (await request(app).get('/api/alerts/suggestions')).body.items;
    expect(s.bill).toEqual({ id: bill.body.id, name: 'Car EMI' });
    expect(s.note.kind).toBe('bill');
    expect(s.options[0].label).toBe('Debt Repayment › Car EMI');
    const line = s.options[0];
    await request(app).post(`/api/alerts/suggestions/${s.id}/add`).send({ categoryId: line.categoryId, itemId: line.itemId, account: { kind: 'bank', name: 'HDFC Savings' } });
    expect((await request(app).get('/api/recurring?month=2027-01')).body.items[0].paid).toMatchObject({ date: '2027-01-10', amount: 10500 });
    await request(app).post(`/api/alerts/suggestions/${s.id}/restore`);
    expect((await request(app).get('/api/recurring?month=2027-01')).body.items[0].paid).toBeNull();
  });

  it('turns senders off, ignores, and disconnects', async () => {
    const { app, google } = await setup(alerts);
    const state = await connect(app);
    await request(app).get(`/api/alerts/gmail/callback?code=good&state=${state}`);
    const [s] = (await request(app).get('/api/alerts/suggestions')).body.items;
    expect((await request(app).post(`/api/alerts/suggestions/${s.id}/ignore`)).status).toBe(204);
    expect((await request(app).get('/api/alerts/suggestions')).body.items).toHaveLength(0);
    const off = await request(app).put('/api/alerts/senders').send({ off: ['HDFC Bank'] });
    expect(off.body.senders.find((x: { name: string }) => x.name === 'HDFC Bank').on).toBe(false);
    expect((await request(app).put('/api/alerts/senders').send({ off: ['Nobody'] })).status).toBe(400);
    expect((await request(app).delete('/api/alerts/gmail')).status).toBe(204);
    expect(google.calls.some((u) => u.startsWith('https://oauth2.googleapis.com/revoke'))).toBe(true);
    expect((await request(app).get('/api/alerts')).body.connected).toBe(false);
  });

  it('is off without a Gmail client', async () => {
    const { app } = createApp(loadConfig({ INDMONEY_MODE: 'mock' } as NodeJS.ProcessEnv), new MemoryRepository(), new MockSource(), { upstox: new UpstoxClient(undefined) });
    expect((await request(app).get('/api/alerts')).body).toMatchObject({ available: false, connected: false });
    expect((await request(app).post('/api/alerts/gmail/start')).status).toBe(404);
  });
});
