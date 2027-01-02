import { randomBytes, timingSafeEqual } from 'node:crypto';
import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import type { AccountKind, BudgetTransaction } from '../domain/budget.js';
import { parseStore as parseRecurring } from '../domain/recurring.js';
import { logger } from '../logger.js';
import type { Repository, UserRepository } from '../repositories/types.js';
import type { SecretBox } from '../security/crypto.js';
import { userRoute as wrap } from '../security/session.js';
import { ALERT_SENDERS, alertQuery, parseAlert, senderOf, textOf, type AlertDirection } from '../services/bankAlerts.js';
import { accessToken, consentUrl, exchangeCode, getMessage, GmailError, revoke, searchMessages, type GmailApp } from '../services/gmail.js';
import { checkTransaction, keepTypedBalances } from './budget.js';
import { localToday } from './goals.js';
import { RECURRING_KEY } from './recurring.js';

type Fetch = typeof fetch;

const GMAIL_KEY = 'gmail';
const STATE_KEY = 'gmail.oauth';
export const SUGGESTIONS_KEY = 'alertSuggestions';
/** Opening the app checks for new alerts at most this often. */
const STALE_MS = 10 * 60 * 1000;
/** How long a consent-page link stays usable. */
const STATE_MS = 15 * 60 * 1000;
/** Back to the app after Google's consent page. */
const APP_RETURN = 'paisatrack://alerts';

interface GmailStore {
  email: string;
  /** Encrypted refresh token. */
  token: string;
  connectedAt: string;
  lastCheck: string | null;
  /** Senders you turned off. */
  off: string[];
  /** Message ids already read, newest last (kept to the last 3,000). */
  seen: string[];
  /** Set when Google stopped accepting the token (access removed in your Google account). */
  broken?: boolean;
}

interface Suggestion {
  id: number;
  messageId: string;
  source: string;
  receivedAt: string;
  /** YYYY-MM-DD in India. */
  date: string;
  direction: AlertDirection;
  amount: number;
  merchant: string | null;
  last4: string | null;
  card: boolean;
  status: 'new' | 'added' | 'ignored';
  transactionId?: number;
  /** The bill this was matched to and marked paid, so Undo can unmark it. */
  paidBill?: { id: number; month: string };
}

interface SuggestionStore { nextId: number; items: Suggestion[] }

const dateInIndia = (iso: string) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Kolkata' }).format(new Date(iso));

function parseJson<T>(raw: string | null, fallback: T): T {
  if (!raw) return fallback;
  try {
    return { ...fallback, ...(JSON.parse(raw) as T) };
  } catch {
    return fallback;
  }
}

const loadGmail = async (repo: UserRepository) => {
  const raw = await repo.getSetting(GMAIL_KEY);
  return raw ? parseJson<GmailStore>(raw, { email: '', token: '', connectedAt: '', lastCheck: null, off: [], seen: [] }) : null;
};
const saveGmail = (repo: UserRepository, g: GmailStore) => repo.setSetting(GMAIL_KEY, JSON.stringify(g));
const loadSuggestions = async (repo: UserRepository) => parseJson<SuggestionStore>(await repo.getSetting(SUGGESTIONS_KEY), { nextId: 1, items: [] });
const saveSuggestions = (repo: UserRepository, s: SuggestionStore) => repo.setSetting(SUGGESTIONS_KEY, JSON.stringify(s));

const words = (s: string) => s.toLowerCase().split(/[^a-z0-9]+/).filter((w) => w.length >= 3);
const overlaps = (a: string, b: string) => {
  const bw = new Set(words(b));
  return words(a).some((w) => bw.has(w));
};

/** Reads new alert emails into suggestions. Returns how many were added. */
export async function checkAlerts(repo: UserRepository, app: GmailApp, box: SecretBox, fetchFn: Fetch, now = new Date()): Promise<number> {
  const g = await loadGmail(repo);
  if (!g || g.broken) return 0;
  let token: string;
  try {
    token = await accessToken(fetchFn, app, box.decrypt(g.token));
  } catch (err) {
    if (err instanceof GmailError && err.revoked) {
      await saveGmail(repo, { ...g, broken: true });
      logger.warn('Gmail access was removed in the Google account; waiting for a reconnect');
      return 0;
    }
    throw err;
  }
  // The first check reads this month; later ones go back a day before the last check, to catch late deliveries.
  const monthStart = Date.parse(`${dateInIndia(now.toISOString()).slice(0, 7)}-01T00:00:00+05:30`);
  const after = g.lastCheck ? Math.min(Date.parse(g.lastCheck) - 24 * 3600 * 1000, now.getTime()) : monthStart;
  const ids = await searchMessages(fetchFn, token, alertQuery(after / 1000, g.off), 150);
  const seen = new Set(g.seen);
  const store = await loadSuggestions(repo);
  let added = 0;
  for (const id of ids.reverse()) {
    if (seen.has(id)) continue;
    seen.add(id);
    g.seen.push(id);
    const m = await getMessage(fetchFn, token, id);
    if (!m) continue;
    const source = senderOf(m.from);
    if (!source || g.off.includes(source)) continue;
    const parsed = parseAlert(m.subject, m.html ? textOf(m.text) : m.text);
    if (!parsed) continue;
    const date = dateInIndia(m.receivedAt);
    // The same payment sent twice (an email and its copy, or two senders): show it once.
    const twin = store.items.some((s) => s.date === date && s.amount === parsed.amount && s.direction === parsed.direction && (s.last4 ?? '') === (parsed.last4 ?? ''));
    if (twin) continue;
    store.items.push({ id: store.nextId++, messageId: id, source, receivedAt: m.receivedAt, date, ...parsed, status: 'new' });
    added++;
  }
  // Keep 120 days of suggestions, and the newest 3,000 message ids.
  const cutoff = new Date(now.getTime() - 120 * 24 * 3600 * 1000).toISOString();
  store.items = store.items.filter((s) => s.receivedAt >= cutoff);
  g.seen = g.seen.slice(-3000);
  g.lastCheck = now.toISOString();
  await saveSuggestions(repo, store);
  await saveGmail(repo, g);
  if (added) logger.info('Bank alerts read', { added });
  return added;
}

interface LineOption { categoryId: number; itemId: number | null; label: string }
interface AccountOption { kind: AccountKind; name: string }

/** Rupa's guess for where a suggestion goes: lines you used for this merchant before, a matching bill, or the usual ones. */
async function viewsOf(repo: UserRepository, items: Suggestion[], today: string) {
  if (!items.length) return [];
  const [{ categories, items: lines }, accounts, recurringRaw] = await Promise.all([repo.getBudgetPlan(), repo.listBudgetAccounts(), repo.getSetting(RECURRING_KEY)]);
  const month = today.slice(0, 7);
  const months = [0, 1, 2, 3].map((n) => {
    const d = new Date(`${month}-15T00:00:00Z`);
    d.setUTCMonth(d.getUTCMonth() - n);
    return d.toISOString().slice(0, 7);
  });
  const history = (await Promise.all(months.map((m) => repo.listBudgetTransactions(m)))).flat();
  const kindOf = new Map(categories.map((c) => [c.id, c.kind]));
  const catName = new Map(categories.map((c) => [c.id, c.name]));
  const label = (categoryId: number, itemId: number | null) => {
    const line = itemId ? lines.find((l) => l.id === itemId) : null;
    return line ? `${catName.get(categoryId)} › ${line.name}` : catName.get(categoryId) ?? 'Category';
  };
  const bills = parseRecurring(recurringRaw).items;
  // Lines by how often you use them, per kind: the fallback when nothing else matches.
  const usage = new Map<string, number>();
  for (const t of history) usage.set(`${t.categoryId}:${t.itemId ?? ''}`, (usage.get(`${t.categoryId}:${t.itemId ?? ''}`) ?? 0) + 1);
  const popular = [...usage.entries()].sort((a, b) => b[1] - a[1]).map(([k]) => {
    const [c, i] = k.split(':');
    return { categoryId: Number(c), itemId: i ? Number(i) : null };
  });

  return items.map((s) => {
    const kind = s.direction === 'out' ? 'expense' : 'income';
    const options: LineOption[] = [];
    const push = (categoryId: number, itemId: number | null) => {
      if (kindOf.get(categoryId) !== kind || options.some((o) => o.categoryId === categoryId && o.itemId === itemId)) return;
      options.push({ categoryId, itemId, label: label(categoryId, itemId) });
    };
    let note: { kind: 'bill' | 'hint'; text: string } | null = null;
    // A bill of about the same amount, not yet paid this month.
    const bill = bills.find((b) => b.direction === s.direction && Math.abs(b.amount - s.amount) <= Math.max(1, b.amount * 0.01) && !b.payments.some((p) => p.month === s.date.slice(0, 7)));
    if (bill) {
      note = { kind: 'bill', text: `Matches your ${bill.name} ${s.direction === 'out' ? 'bill' : 'payment'} · adding marks it ${s.direction === 'out' ? 'paid' : 'received'}` };
      for (const l of lines.filter((x) => overlaps(bill.name, x.name))) push(l.categoryId, l.id);
    }
    // What you recorded before for this merchant.
    const merchant = s.merchant ?? '';
    const before = merchant ? history.filter((t) => t.description && overlaps(merchant, t.description)) : [];
    for (const t of before) push(t.categoryId, t.itemId);
    const sameAmount = history.find((t) => t.amount === s.amount && kindOf.get(t.categoryId) === kind && t.date.slice(0, 7) !== s.date.slice(0, 7));
    if (!note && sameAmount) note = { kind: 'hint', text: `Same amount as ${label(sameAmount.categoryId, sameAmount.itemId).split(' › ').pop()} on ${sameAmount.date.slice(8)}/${sameAmount.date.slice(5, 7)}` };
    if (sameAmount) push(sameAmount.categoryId, sameAmount.itemId);
    // Lines whose name matches the merchant ("Netflix" line for a Netflix charge).
    if (merchant) for (const l of lines.filter((x) => overlaps(merchant, x.name))) push(l.categoryId, l.id);
    for (const p of popular) if (options.length < 3) push(p.categoryId, p.itemId);
    for (const l of lines) if (options.length < 3) push(l.categoryId, l.id);
    for (const c of categories) if (options.length < 3) push(c.id, null);

    // The account: by its last 4 digits, else the bank's name and type.
    const bankWord = words(s.source)[0] ?? '';
    const wantKind: AccountKind = s.card ? 'credit_card' : s.source === 'UPI apps' ? 'bank' : 'bank';
    const account =
      (s.last4 && accounts.find((a) => a.name.includes(s.last4!))) ||
      accounts.find((a) => a.kind === wantKind && bankWord && a.name.toLowerCase().includes(bankWord)) ||
      null;
    return {
      id: s.id, source: s.source, receivedAt: s.receivedAt, date: s.date, direction: s.direction, amount: s.amount,
      merchant: s.merchant, last4: s.last4, card: s.card,
      account: account ? { kind: account.kind, name: account.name } : null,
      options: options.slice(0, 4),
      bill: bill ? { id: bill.id, name: bill.name } : null,
      note,
    };
  });
}

/** Gmail bank alerts and Rupa's suggestions from them. `box` encrypts the Gmail token; without it, connecting is off. */
export function alertsRouter({ config, box, fetchFn = fetch, today = localToday, now = () => new Date() }: {
  config: { GMAIL_CLIENT_ID?: string; GMAIL_CLIENT_SECRET?: string; BACKEND_URL: string };
  box?: SecretBox;
  fetchFn?: Fetch;
  today?: () => string;
  now?: () => Date;
}): Router {
  const r = Router();
  const gmailApp: GmailApp | null = config.GMAIL_CLIENT_ID && config.GMAIL_CLIENT_SECRET
    ? { clientId: config.GMAIL_CLIENT_ID, clientSecret: config.GMAIL_CLIENT_SECRET, redirectUri: `${config.BACKEND_URL.replace(/\/+$/, '')}/api/alerts/gmail/callback` }
    : null;
  const ready = !!(gmailApp && box);
  const fail = (res: Response, status: number, code: string, message: string) => res.status(status).json({ error: { code, message } });
  const idOf = (req: Request) => {
    const id = Number(req.params.id);
    return Number.isInteger(id) && id > 0 ? id : null;
  };
  const running = new Map<number, Promise<number>>();
  /** One check at a time per person; opening the app only checks when the last one is 10 minutes old. */
  const check = async (userId: number, repo: UserRepository, force: boolean) => {
    if (!ready) return;
    const g = await loadGmail(repo);
    if (!g || g.broken) return;
    if (!force && g.lastCheck && now().getTime() - Date.parse(g.lastCheck) < STALE_MS) return;
    const key = userId;
    const current = running.get(key) ?? checkAlerts(repo, gmailApp!, box!, fetchFn, now()).finally(() => running.delete(key));
    running.set(key, current);
    try {
      await current;
    } catch (err) {
      logger.warn('Checking Gmail for bank alerts failed', { error: err instanceof Error ? err.message : String(err) });
    }
  };

  const status = async (repo: UserRepository) => {
    const [g, store] = await Promise.all([loadGmail(repo), loadSuggestions(repo)]);
    const month = today().slice(0, 7);
    const counts = new Map<string, number>();
    for (const s of store.items) if (s.date.startsWith(month)) counts.set(s.source, (counts.get(s.source) ?? 0) + 1);
    return {
      available: ready,
      connected: !!g,
      needsReconnect: !!g?.broken,
      email: g?.email ?? null,
      lastCheck: g?.lastCheck ?? null,
      pending: store.items.filter((s) => s.status === 'new').length,
      senders: ALERT_SENDERS.map((s) => ({ name: s.name, domains: s.domains, on: !(g?.off ?? []).includes(s.name), count: counts.get(s.name) ?? 0 })),
    };
  };

  r.get('/', wrap(async (_req, res, repo) => res.json(await status(repo))));

  // The link to Google's consent page; the app opens it in the browser.
  r.post('/gmail/start', wrap(async (req, res, repo) => {
    if (!ready) return fail(res, 404, 'gmail_disabled', 'Reading bank alerts from Gmail isn’t set up on this server yet.');
    const userId = req.userId;
    const secret = randomBytes(24).toString('base64url');
    await repo.setSetting(STATE_KEY, JSON.stringify({ secret, at: now().toISOString() }));
    res.json({ url: consentUrl(gmailApp!, `${userId ?? 0}.${secret}`) });
  }));

  r.delete('/gmail', wrap(async (_req, res, repo) => {
    const g = await loadGmail(repo);
    if (g && box) {
      try {
        await revoke(fetchFn, box.decrypt(g.token));
      } catch {
        // A token that can't be read is simply dropped.
      }
    }
    const store = await loadSuggestions(repo);
    await repo.deleteSettings([GMAIL_KEY, STATE_KEY]);
    await saveSuggestions(repo, { ...store, items: store.items.filter((s) => s.status !== 'new') });
    res.status(204).end();
  }));

  r.put('/senders', wrap(async (req, res, repo) => {
    const parsed = z.object({ off: z.array(z.enum(ALERT_SENDERS.map((s) => s.name) as [string, ...string[]])).max(ALERT_SENDERS.length) }).safeParse(req.body);
    if (!parsed.success) return fail(res, 400, 'invalid', 'Pick senders from the list');
    const g = await loadGmail(repo);
    if (!g) return fail(res, 409, 'not_connected', 'Connect Gmail first');
    await saveGmail(repo, { ...g, off: parsed.data.off });
    // Suggestions from a sender you turned off go away.
    const store = await loadSuggestions(repo);
    await saveSuggestions(repo, { ...store, items: store.items.filter((s) => s.status !== 'new' || !parsed.data.off.includes(s.source)) });
    res.json(await status(repo));
  }));

  const suggestions = async (repo: UserRepository) => {
    const store = await loadSuggestions(repo);
    const g = await loadGmail(repo);
    const fresh = store.items.filter((s) => s.status === 'new').sort((a, b) => b.receivedAt.localeCompare(a.receivedAt));
    return { lastCheck: g?.lastCheck ?? null, connected: !!g, items: await viewsOf(repo, fresh, today()) };
  };

  // Rupa's suggestions, after checking for new alerts when the last check is 10 minutes old (?refresh=1: now).
  r.get('/suggestions', wrap(async (req, res, repo) => {
    await check(req.userId ?? -1, repo, req.query.refresh === '1');
    res.json(await suggestions(repo));
  }));

  const accountRef = z.object({ kind: z.enum(['bank', 'credit_card', 'cash', 'wallet', 'other']), name: z.string().trim().min(1).max(120) });
  const addSchema = z.object({ categoryId: z.number().int().positive(), itemId: z.number().int().positive().nullable().default(null), account: accountRef, markBill: z.boolean().default(true) });

  /** Adds a suggestion to the budget: a transaction on the line you chose, and the matching bill marked paid. */
  const add = async (repo: UserRepository, s: Suggestion, body: z.infer<typeof addSchema>): Promise<{ ok: true; txn: BudgetTransaction } | { ok: false; status: 400 | 404; message: string }> => {
    const checked = await checkTransaction(repo, {
      date: s.date, amount: s.amount, categoryId: body.categoryId, itemId: body.itemId, account: body.account,
      description: s.merchant ?? `${s.source} alert`,
    });
    if (!checked.ok) return checked;
    const txn = await repo.createBudgetTransaction(checked.txn);
    s.status = 'added';
    s.transactionId = txn.id;
    if (body.markBill) {
      const [view] = await viewsOf(repo, [{ ...s, status: 'new' }], today());
      if (view?.bill) {
        const raw = await repo.getSetting(RECURRING_KEY);
        const recurring = parseRecurring(raw);
        const bill = recurring.items.find((b) => b.id === view.bill!.id);
        const month = s.date.slice(0, 7);
        if (bill && !bill.payments.some((p) => p.month === month)) {
          bill.payments = [...bill.payments, { month, date: s.date, amount: s.amount }].sort((a, b) => a.month.localeCompare(b.month));
          await repo.setSetting(RECURRING_KEY, JSON.stringify(recurring));
          s.paidBill = { id: bill.id, month };
        }
      }
    }
    return { ok: true, txn };
  };

  r.post('/suggestions/:id/add', wrap(async (req, res, repo) => {
    const parsed = addSchema.safeParse(req.body);
    if (!parsed.success) return fail(res, 400, 'invalid', parsed.error.issues[0]?.path.includes('account') ? 'Pick the account this was paid from or received in' : 'Pick a category');
    const store = await loadSuggestions(repo);
    const s = store.items.find((x) => x.id === idOf(req));
    if (!s || s.status !== 'new') return fail(res, 404, 'not_found', 'That suggestion is no longer there');
    const done = await add(repo, s, parsed.data);
    if (!done.ok) return fail(res, done.status, done.status === 404 ? 'not_found' : 'invalid', done.message);
    await saveSuggestions(repo, store);
    res.status(201).json({ transaction: done.txn, paidBill: s.paidBill ?? null });
  }));

  r.post('/suggestions/:id/ignore', wrap(async (req, res, repo) => {
    const store = await loadSuggestions(repo);
    const s = store.items.find((x) => x.id === idOf(req));
    if (!s || s.status !== 'new') return fail(res, 404, 'not_found', 'That suggestion is no longer there');
    s.status = 'ignored';
    await saveSuggestions(repo, store);
    res.status(204).end();
  }));

  // Undo: an ignored suggestion comes back; an added one also loses its transaction and the bill it marked paid.
  r.post('/suggestions/:id/restore', wrap(async (req, res, repo) => {
    const store = await loadSuggestions(repo);
    const s = store.items.find((x) => x.id === idOf(req));
    if (!s) return fail(res, 404, 'not_found', 'That suggestion is no longer there');
    if (s.status === 'added' && s.transactionId) {
      const before = await repo.getBudgetTransaction(s.transactionId);
      if (before && (await repo.deleteBudgetTransaction(s.transactionId))) {
        await keepTypedBalances(repo, { type: 'transaction', entry: { ...before, account: before.account && { ...before.account } } }, null, null);
      }
    }
    if (s.paidBill) {
      const recurring = parseRecurring(await repo.getSetting(RECURRING_KEY));
      const bill = recurring.items.find((b) => b.id === s.paidBill!.id);
      if (bill) {
        bill.payments = bill.payments.filter((p) => !(p.month === s.paidBill!.month && p.date === s.date && p.amount === s.amount));
        await repo.setSetting(RECURRING_KEY, JSON.stringify(recurring));
      }
    }
    s.status = 'new';
    delete s.transactionId;
    delete s.paidBill;
    await saveSuggestions(repo, store);
    res.status(204).end();
  }));

  // Add all: each goes on Rupa's first suggestion and the account found for it; ones with no account are left.
  r.post('/suggestions/add-all', wrap(async (req, res, repo) => {
    const ids = z.object({ ids: z.array(z.number().int().positive()).max(200) }).safeParse(req.body);
    if (!ids.success) return fail(res, 400, 'invalid', 'Send the suggestions to add');
    const store = await loadSuggestions(repo);
    const chosen = store.items.filter((s) => s.status === 'new' && ids.data.ids.includes(s.id));
    const views = await viewsOf(repo, chosen, today());
    const added: number[] = [];
    for (const s of chosen) {
      const v = views.find((x) => x.id === s.id);
      const line = v?.options[0];
      if (!v?.account || !line) continue;
      const done = await add(repo, s, { categoryId: line.categoryId, itemId: line.itemId, account: v.account, markBill: true });
      if (done.ok) added.push(s.id);
    }
    await saveSuggestions(repo, store);
    res.json({ added, skipped: chosen.length - added.length });
  }));

  return r;
}

/**
 * Google sends you back here after the consent page (no PaisaTrack sign-in in that browser, so the one-time
 * `state` says who asked). The Gmail token is stored encrypted, then the browser returns to the app.
 */
export function gmailCallbackRouter({ config, repo, box, fetchFn = fetch, now = () => new Date() }: {
  config: { GMAIL_CLIENT_ID?: string; GMAIL_CLIENT_SECRET?: string; BACKEND_URL: string };
  repo: Repository;
  box?: SecretBox;
  fetchFn?: Fetch;
  now?: () => Date;
}): Router {
  const r = Router();
  const back = (res: Response, result: string) => res.redirect(302, `${APP_RETURN}?gmail=${result}`);
  r.get('/', async (req, res) => {
    try {
      if (!config.GMAIL_CLIENT_ID || !config.GMAIL_CLIENT_SECRET || !box) return back(res, 'unavailable');
      const state = String(req.query.state ?? '');
      const [idPart, secret] = state.split('.');
      const userId = Number(idPart);
      if (!Number.isInteger(userId) || userId < 0 || !secret) return back(res, 'error');
      const user = repo.forUser(userId);
      const saved = parseJson<{ secret: string; at: string }>(await user.getSetting(STATE_KEY), { secret: '', at: '' });
      const a = Buffer.from(saved.secret);
      const b = Buffer.from(secret);
      if (!saved.secret || a.length !== b.length || !timingSafeEqual(a, b) || now().getTime() - Date.parse(saved.at) > STATE_MS) return back(res, 'error');
      await user.deleteSettings([STATE_KEY]);
      if (req.query.error || !req.query.code) return back(res, 'cancelled');
      const app: GmailApp = { clientId: config.GMAIL_CLIENT_ID, clientSecret: config.GMAIL_CLIENT_SECRET, redirectUri: `${config.BACKEND_URL.replace(/\/+$/, '')}/api/alerts/gmail/callback` };
      const { refreshToken, email } = await exchangeCode(fetchFn, app, String(req.query.code));
      const old = await loadGmail(user);
      await saveGmail(user, { email, token: box.encrypt(refreshToken), connectedAt: now().toISOString(), lastCheck: old?.email === email ? old.lastCheck : null, off: old?.off ?? [], seen: old?.email === email ? old.seen : [] });
      logger.info('Gmail connected for bank alerts', { userId });
      return back(res, 'connected');
    } catch (err) {
      logger.warn('Connecting Gmail failed', { error: err instanceof Error ? err.message : String(err) });
      return back(res, err instanceof GmailError && err.status === 403 ? 'denied' : 'error');
    }
  });
  return r;
}
