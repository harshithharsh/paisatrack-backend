import express, { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import { BudgetParseError, parseBudgetWorkbook } from '../budget/parseExcel.js';
import { CURRENCIES, monthOf, savingsForMonth, type AccountKind, type BudgetTransaction, type Currency, type InrRates, type StoredBudgetAccount } from '../domain/budget.js';
import type { ManualLiability } from '../domain/manualLiabilities.js';
import type { DataSource } from '../domain/types.js';
import type { Snapshot, UserRepository } from '../repositories/types.js';
import { userRoute as wrap } from '../security/session.js';
import type { FxService } from '../services/fx.js';

/** INDmoney's asset type for bank savings accounts (networth_holdings asset_type SA). */
export const SAVINGS_ASSET_TYPE = 'Savings Accounts';

const month = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'Use YYYY-MM');
const money = z.number().finite().min(0, 'Amounts cannot be negative').max(1e13, 'Amount is too large');
export const itemSchema = z.object({
  name: z.string().trim().min(1, 'Name is required').max(160),
  planned: money,
  note: z.string().trim().max(500).nullable().default(null).transform((v) => (v ? v : null)),
});

const isoDate = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD').refine((d) => {
  const t = new Date(`${d}T00:00:00Z`);
  return !Number.isNaN(t.getTime()) && t.toISOString().startsWith(d);
}, 'Not a real date');
export const txnSchema = z.object({
  date: isoDate,
  // INR amount; for another currency it is worked out here from foreignAmount × fxRate.
  amount: z.number().finite().positive('Amount must be more than zero').max(1e13, 'Amount is too large').optional(),
  currency: z.enum(CURRENCIES).default('INR'),
  foreignAmount: z.number().finite().positive('Amount must be more than zero').max(1e11, 'Amount is too large').nullable().default(null),
  fxRate: z.number().finite().positive('Enter the exchange rate').max(1000, 'That exchange rate looks wrong').nullable().default(null),
  categoryId: z.number().int().positive(),
  itemId: z.number().int().positive().nullable().default(null),
  account: z.object({ kind: z.enum(['bank', 'credit_card', 'cash', 'wallet', 'other']), name: z.string().trim().min(1).max(120) }).nullable().default(null),
  description: z.string().trim().max(200).nullable().default(null).transform((v) => (v ? v : null)),
}).superRefine((t, ctx) => {
  // Every transaction says which account the money moved through (bank, card, cash or wallet).
  if (t.account === null) ctx.addIssue({ code: 'custom', message: 'Pick the account this was paid from or received in', path: ['account'] });
  if (t.currency === 'INR' && t.amount === undefined) ctx.addIssue({ code: 'custom', message: 'Amount must be more than zero', path: ['amount'] });
  if (t.currency !== 'INR' && t.foreignAmount === null) ctx.addIssue({ code: 'custom', message: 'Enter the amount', path: ['foreignAmount'] });
  if (t.currency !== 'INR' && t.fxRate === null) ctx.addIssue({ code: 'custom', message: 'Enter the exchange rate', path: ['fxRate'] });
}).transform((t) =>
  t.currency === 'INR'
    ? { ...t, amount: t.amount!, foreignAmount: null, fxRate: null }
    : { ...t, amount: Math.round(t.foreignAmount! * t.fxRate! * 100) / 100 },
);

export interface BudgetAccount {
  /** null for an account that only appears on transactions (not in your list). */
  id: number | null;
  kind: AccountKind;
  name: string;
  /** Your own figure, typed by you, in the account's currency: money in it, or what a card owes. */
  balance: number | null;
  currency: Currency;
  /** The balance in INR (converted at today's rate for a foreign-currency account; null if no rate is available). */
  balanceInr: number | null;
  balanceUpdatedAt: string | null;
  /** The figure you last typed; `balance` is this plus what you recorded on the account since. */
  enteredBalance: number | null;
  /** How the transactions recorded since you typed the balance moved it, and how many there were. */
  sinceEntered: { change: number; count: number };
  /** INDmoney's figure for the same account (bank balance or card due), shown only for reference. */
  reference: { amount: number | null; dueDate: string | null; at: string | null; source: 'indmoney' | 'manual' } | null;
  /** This month's tracked money out of (spent) and into (received) the account. */
  spent: number;
  received: number;
  count: number;
}

export const accountSchema = z.object({
  kind: z.enum(['bank', 'credit_card', 'cash', 'wallet', 'other']),
  name: z.string().trim().min(1, 'Name is required').max(120),
  balance: z.number().finite().min(-1e13).max(1e13).nullable().default(null),
  currency: z.enum(CURRENCIES).default('INR'),
});

/** The user setting holding the currency new transactions and accounts start in. */
export const DEFAULT_CURRENCY_KEY = 'budget:default_currency';

/** INR per unit of `c`, or null when today's rate is unknown. */
export const inrPer = (c: Currency, rates: InrRates | null): number | null => (c === 'INR' ? 1 : rates?.[c] ?? null);

const r2 = (n: number) => Math.round(n * 100) / 100;

/** INDmoney bank accounts and cards, and manual cards, keyed the way an account's reference_key names them. */
function referenceFigures(snapshot: Snapshot | null, manualDebts: ManualLiability[]) {
  const at = snapshot?.capturedAt ?? null;
  const refs = new Map<string, NonNullable<BudgetAccount['reference']>>();
  for (const h of snapshot?.holdings ?? []) {
    if (h.assetType === SAVINGS_ASSET_TYPE) refs.set(`indmoney:bank:${h.assetName}`, { amount: h.currentValue, dueDate: null, at, source: 'indmoney' });
  }
  for (const l of snapshot?.liabilities?.items ?? []) {
    if (l.kind === 'credit_card' && !l.source) refs.set(`indmoney:credit_card:${l.name}`, { amount: l.amount, dueDate: l.dueDate, at, source: 'indmoney' });
  }
  for (const d of manualDebts) {
    if (d.kind === 'credit_card') refs.set(`manual:${d.id}`, { amount: d.amount, dueDate: d.dueDate, at: d.updatedAt, source: 'manual' });
  }
  return refs;
}

/** The list a new Budget starts with: INDmoney bank accounts and cards, manual cards, and Cash. Balances start empty. */
export function startingAccounts(snapshot: Snapshot | null, manualDebts: ManualLiability[]) {
  return [
    ...(snapshot?.holdings ?? []).filter((h) => h.assetType === SAVINGS_ASSET_TYPE)
      .map((h) => ({ kind: 'bank' as const, name: h.assetName, referenceKey: `indmoney:bank:${h.assetName}` })),
    ...(snapshot?.liabilities?.items ?? []).filter((l) => l.kind === 'credit_card' && !l.source)
      .map((l) => ({ kind: 'credit_card' as const, name: l.name, referenceKey: `indmoney:credit_card:${l.name}` })),
    ...manualDebts.filter((d) => d.kind === 'credit_card')
      .map((d) => ({ kind: 'credit_card' as const, name: d.name, referenceKey: `manual:${d.id}` })),
    { kind: 'cash' as const, name: 'Cash', referenceKey: null },
  ].map((a) => ({ ...a, currency: 'INR' as const })).filter((a, i, all) => all.findIndex((b) => b.kind === a.kind && b.name === a.name) === i);
}

/**
 * How transactions recorded on an account after you typed its balance move it: money in adds and money out
 * takes away; on a card, spending adds to what it owes and a refund takes away. A foreign-currency account counts
 * entries in its own currency as they are and the rest by their INR value at today's rate (skipped without one).
 */
export function sinceEntered(
  a: Pick<StoredBudgetAccount, 'kind' | 'name' | 'balance' | 'currency' | 'balanceUpdatedAt'>,
  recent: BudgetTransaction[],
  kindOf: Map<number, 'income' | 'expense'>,
  rates: InrRates | null,
): { change: number; count: number } {
  if (a.balance === null || !a.balanceUpdatedAt) return { change: 0, count: 0 };
  const from = Date.parse(a.balanceUpdatedAt);
  let change = 0;
  let count = 0;
  for (const t of recent) {
    if (!t.account || t.account.kind !== a.kind || t.account.name !== a.name || Date.parse(t.createdAt) <= from) continue;
    const rate = inrPer(a.currency, rates);
    const amount = a.currency === 'INR' ? t.amount : t.currency === a.currency ? t.foreignAmount : rate ? t.amount / rate : null;
    if (amount === null) continue;
    const moneyIn = kindOf.get(t.categoryId) === 'income';
    change += (moneyIn ? 1 : -1) * (a.kind === 'credit_card' ? -1 : 1) * amount;
    count++;
  }
  return { change: r2(change), count };
}

/**
 * Your accounts with this month's money in and out, plus INDmoney's figure for reference. Accounts
 * that only appear on transactions (removed from your list, or typed as "other") are listed after.
 */
export function accountsFor(
  stored: StoredBudgetAccount[],
  snapshot: Snapshot | null,
  manualDebts: ManualLiability[],
  txns: BudgetTransaction[],
  kindOf: Map<number, 'income' | 'expense'>,
  rates: InrRates | null = null,
  /** Transactions recorded after the oldest typed balance (any date); they move balances typed before them. */
  recent: BudgetTransaction[] = [],
): BudgetAccount[] {
  const refs = referenceFigures(snapshot, manualDebts);
  const inr = (balance: number | null, currency: Currency) => {
    const rate = inrPer(currency, rates);
    return balance === null || rate === null ? null : r2(balance * rate);
  };
  const list: BudgetAccount[] = stored.map((a) => {
    const since = sinceEntered(a, recent, kindOf, rates);
    const balance = a.balance === null ? null : r2(a.balance + since.change);
    return {
      id: a.id, kind: a.kind, name: a.name, balance, currency: a.currency, balanceInr: inr(balance, a.currency),
      balanceUpdatedAt: a.balanceUpdatedAt, enteredBalance: a.balance, sinceEntered: since,
      reference: a.referenceKey ? refs.get(a.referenceKey) ?? null : null, spent: 0, received: 0, count: 0,
    };
  });
  for (const t of txns) {
    if (!t.account) continue;
    let a = list.find((x) => x.kind === t.account!.kind && x.name === t.account!.name);
    if (!a) {
      list.push((a = {
        id: null, ...t.account, balance: null, currency: 'INR', balanceInr: null, balanceUpdatedAt: null, enteredBalance: null,
        sinceEntered: { change: 0, count: 0 }, reference: null, spent: 0, received: 0, count: 0,
      }));
    }
    if (kindOf.get(t.categoryId) === 'income') a.received = r2(a.received + t.amount);
    else a.spent = r2(a.spent + t.amount);
    a.count++;
  }
  return list;
}

export type BudgetTransactionBody = z.infer<typeof txnSchema>;

/** Validates a transaction and checks its category and line exist (shared by the API and the assistant). */
export async function checkTransaction(repo: UserRepository, body: unknown):
  Promise<{ ok: true; txn: BudgetTransactionBody } | { ok: false; status: 400 | 404; message: string }> {
  const parsed = txnSchema.safeParse(body);
  if (!parsed.success) return { ok: false, status: 400, message: parsed.error.issues[0]?.message ?? 'Invalid input' };
  const { categories, items } = await repo.getBudgetPlan();
  const t = parsed.data;
  if (!categories.some((c) => c.id === t.categoryId)) return { ok: false, status: 404, message: 'Category not found' };
  if (t.itemId !== null && !items.some((i) => i.id === t.itemId && i.categoryId === t.categoryId)) {
    return { ok: false, status: 400, message: 'That line is not in this category' };
  }
  return { ok: true, txn: t };
}

/** `view` reads one user's month through the repository it is given. */
export type BudgetRouter = Router & { view: (repo: UserRepository, m: string) => Promise<Record<string, unknown>> };

/**
 * Today's balances of the accounts on the Budget page (the figure typed plus what was recorded since), for net worth.
 * Reads only; never creates the starting accounts. Foreign-currency accounts have no ₹ figure without `rates`.
 */
export async function currentAccountBalances(repo: UserRepository, snapshot: Snapshot | null, rates: InrRates | null = null): Promise<(BudgetAccount & { referenceKey: string | null })[]> {
  const [stored, { categories }, manualDebts] = await Promise.all([repo.listBudgetAccounts(), repo.getBudgetPlan(), repo.listManualLiabilities()]);
  if (!stored.some((a) => a.balance !== null)) return [];
  const anchors = stored.map((x) => x.balanceUpdatedAt).filter((x): x is string => x !== null).sort();
  const recent = anchors.length ? await repo.listBudgetTransactionsCreatedAfter(anchors[0]) : [];
  const kindOf = new Map(categories.map((c) => [c.id, c.kind] as [number, 'income' | 'expense']));
  const keyOf = new Map(stored.map((a) => [a.id, a.referenceKey ?? null]));
  return accountsFor(stored, snapshot, manualDebts, [], kindOf, rates, recent)
    .filter((a) => a.id !== null)
    .map((a) => ({ ...a, referenceKey: keyOf.get(a.id!) ?? null }));
}

/** Monthly budget: the plan, transactions against it, and the bank accounts and cards they moved through. */
export function budgetRouter({ dataSource, today = () => new Date(), fx }: {
  dataSource: DataSource;
  today?: () => Date;
  /** Today's rates for foreign-currency accounts; without them, those balances have no ₹ equivalent. */
  fx?: FxService;
}): BudgetRouter {
  const r = Router();
  const bad = (res: Response, err: z.ZodError) => res.status(400).json({ error: { code: 'invalid', message: err.issues[0]?.message ?? 'Invalid input' } });
  const notFound = (res: Response, what = 'Budget line') => res.status(404).json({ error: { code: 'not_found', message: `${what} not found` } });
  const idOf = (req: Request) => {
    const id = Number(req.params.id);
    return Number.isInteger(id) && id > 0 ? id : null;
  };

  /** Everything the Budget page shows for a month (also what the assistant reads). */
  const view = async (repo: UserRepository, m: string) => {
    const [{ categories, items }, txns, history, snapshot, manualDebts] = await Promise.all([
      repo.getBudgetPlan(),
      repo.listBudgetTransactions(m),
      repo.savingsHistory(dataSource, SAVINGS_ASSET_TYPE),
      repo.latestSnapshot(dataSource),
      repo.listManualLiabilities(),
    ]);
    const [stored, table] = await Promise.all([accountList(repo, snapshot, manualDebts), fx?.inrRates() ?? null]);
    const anchors = stored.map((x) => x.balanceUpdatedAt).filter((x): x is string => x !== null).sort();
    const recent = anchors.length ? await repo.listBudgetTransactionsCreatedAfter(anchors[0]) : [];
    const sumOf = (ts: BudgetTransaction[]) => r2(ts.reduce((a, t) => a + t.amount, 0));

    const cats = categories.map((c) => {
      const catTxns = txns.filter((t) => t.categoryId === c.id);
      const lines = items
        .filter((i) => i.categoryId === c.id)
        .sort((a, b) => a.position - b.position || a.id - b.id)
        .map((i) => {
          const own = catTxns.filter((t) => t.itemId === i.id);
          return { ...i, actual: sumOf(own), count: own.length };
        });
      return {
        ...c,
        items: lines,
        planned: r2(lines.reduce((a, l) => a + l.planned, 0)),
        actual: sumOf(catTxns),
        count: catTxns.length,
        /** Recorded against the category without picking a line. */
        unassigned: sumOf(catTxns.filter((t) => t.itemId === null)),
      };
    });
    const kindOf = new Map(categories.map((c) => [c.id, c.kind]));
    const income = cats.filter((c) => c.kind === 'income');
    const expense = cats.filter((c) => c.kind === 'expense');
    const plannedIncome = r2(income.reduce((a, c) => a + c.planned, 0));
    const plannedExpense = r2(expense.reduce((a, c) => a + c.planned, 0));

    return {
      month: m,
      hasPlan: items.length > 0,
      categories: cats,
      transactions: txns,
      totals: {
        plannedIncome,
        plannedExpense,
        unallocated: r2(plannedIncome - plannedExpense),
        actualIncome: r2(income.reduce((a, c) => a + c.actual, 0)),
        actualExpense: r2(expense.reduce((a, c) => a + c.actual, 0)),
        transactions: txns.length,
      },
      accounts: accountsFor(stored, snapshot, manualDebts, txns, kindOf, table?.rates ?? null, recent),
      fx: { usdInr: table?.rates.USD ?? null, rates: table?.rates ?? {}, asOf: table?.asOf ?? null },
      savings: { source: 'indmoney', assetType: SAVINGS_ASSET_TYPE, ...savingsForMonth(history, m) },
    };
  };

  r.get('/', wrap(async (req, res, repo) => {
    const parsed = month.optional().safeParse(req.query.month);
    if (!parsed.success) return bad(res, parsed.error);
    res.json(await view(repo, parsed.data ?? monthOf(today())));
  }));

  /**
   * Your account list. An empty list starts from INDmoney's accounts and Cash, with no balances; after that
   * the list is yours and syncs never change it. (Removing every account starts it again from INDmoney.)
   */
  const accountList = async (repo: UserRepository, snapshot: Snapshot | null, manualDebts: ManualLiability[]) => {
    const stored = await repo.listBudgetAccounts();
    if (stored.length) return stored;
    for (const a of startingAccounts(snapshot, manualDebts)) await repo.createBudgetAccount({ ...a, balance: null });
    return repo.listBudgetAccounts();
  };
  const isDuplicate = (err: unknown) => /unique|duplicate/i.test(String(err));
  const duplicateAccount = (res: Response) =>
    res.status(409).json({ error: { code: 'duplicate', message: 'You already have an account of this type with that name.' } });

  /**
   * Money in and out per month for the last N months (oldest first), from recorded transactions: income categories
   * count as money in, expense categories as money out. Saved = in − out.
   */
  r.get('/cashflow', wrap(async (req, res, repo) => {
    const n = Math.min(24, Math.max(1, Number(req.query.months) || 6));
    const now = today();
    const past = Array.from({ length: n }, (_, i) => monthOf(new Date(now.getFullYear(), now.getMonth() - (n - 1 - i), 1)));
    const [{ categories }, ...pastTxns] = await Promise.all([repo.getBudgetPlan(), ...past.map((m) => repo.listBudgetTransactions(m))]);
    // Start at the first month with anything recorded (this month if nothing is), so the chart doesn't open with
    // empty months from before you began; the freed slots show the coming months, blank until they arrive.
    const first = pastTxns.findIndex((t) => t.length > 0);
    const from = first < 0 ? n - 1 : first;
    const months = past.slice(from);
    const perMonth = pastTxns.slice(from);
    const upcoming = Array.from({ length: from }, (_, i) => monthOf(new Date(now.getFullYear(), now.getMonth() + 1 + i, 1)));
    const kindOf = new Map(categories.map((c) => [c.id, c.kind]));
    res.json({
      months: months.map((month, i) => {
        const txns = perMonth[i];
        const sum = (kind: 'income' | 'expense') => r2(txns.filter((t) => kindOf.get(t.categoryId) === kind).reduce((a, t) => a + t.amount, 0));
        const income = sum('income');
        const expense = sum('expense');
        return { month, income, expense, saved: r2(income - expense), transactions: txns.length };
      }).concat(upcoming.map((month) => ({ month, income: 0, expense: 0, saved: 0, transactions: 0, upcoming: true }))),
    });
  }));

  /** Today's rates (INR per unit of each currency), for converting foreign entries as they are typed. */
  r.get('/fx', wrap(async (_req, res) => {
    const table = (await fx?.inrRates()) ?? null;
    res.json({ usdInr: table?.rates.USD ?? null, rates: table?.rates ?? {}, asOf: table?.asOf ?? null, currencies: CURRENCIES });
  }));

  /** The currency new transactions and accounts start in (Settings). Totals stay in INR whatever it is. */
  r.get('/currency', wrap(async (_req, res, repo) => {
    const saved = await repo.getSetting(DEFAULT_CURRENCY_KEY);
    res.json({ currency: (CURRENCIES as readonly string[]).includes(saved ?? '') ? saved : 'INR', currencies: CURRENCIES });
  }));

  r.put('/currency', wrap(async (req, res, repo) => {
    const parsed = z.object({ currency: z.enum(CURRENCIES) }).safeParse(req.body);
    if (!parsed.success) return bad(res, parsed.error);
    await repo.setSetting(DEFAULT_CURRENCY_KEY, parsed.data.currency);
    res.json({ currency: parsed.data.currency, currencies: CURRENCIES });
  }));

  r.post('/accounts', wrap(async (req, res, repo) => {
    const parsed = accountSchema.safeParse(req.body);
    if (!parsed.success) return bad(res, parsed.error);
    try {
      return res.status(201).json(await repo.createBudgetAccount(parsed.data));
    } catch (err) {
      if (isDuplicate(err)) return duplicateAccount(res);
      throw err;
    }
  }));

  r.put('/accounts/:id', wrap(async (req, res, repo) => {
    const id = idOf(req);
    const parsed = accountSchema.safeParse(req.body);
    if (!parsed.success) return bad(res, parsed.error);
    try {
      const a = id ? await repo.updateBudgetAccount(id, parsed.data) : null;
      return a ? res.json(a) : notFound(res, 'Account');
    } catch (err) {
      if (isDuplicate(err)) return duplicateAccount(res);
      throw err;
    }
  }));

  r.delete('/accounts/:id', wrap(async (req, res, repo) => {
    const id = idOf(req);
    if (!id || !(await repo.deleteBudgetAccount(id))) return notFound(res, 'Account');
    res.status(204).end();
  }));

  /** Validates a transaction body and that its line belongs to its category; sends the error itself. */
  const checkTxn = async (repo: UserRepository, body: unknown, res: Response) => {
    const checked = await checkTransaction(repo, body);
    if (checked.ok) return checked.txn;
    res.status(checked.status).json({ error: { code: checked.status === 404 ? 'not_found' : 'invalid', message: checked.message } });
  };

  r.post('/transactions', wrap(async (req, res, repo) => {
    const t = await checkTxn(repo, req.body, res);
    if (t) res.status(201).json(await repo.createBudgetTransaction(t));
  }));

  r.put('/transactions/:id', wrap(async (req, res, repo) => {
    const id = idOf(req);
    if (!id) return notFound(res, 'Transaction');
    const t = await checkTxn(repo, req.body, res);
    if (!t) return;
    const saved = await repo.updateBudgetTransaction(id, t);
    return saved ? res.json(saved) : notFound(res, 'Transaction');
  }));

  r.delete('/transactions/:id', wrap(async (req, res, repo) => {
    const id = idOf(req);
    if (!id || !(await repo.deleteBudgetTransaction(id))) return notFound(res, 'Transaction');
    res.status(204).end();
  }));

  const categorySchema = z.object({ name: z.string().trim().min(1, 'Name is required').max(120), kind: z.enum(['income', 'expense']) });
  const duplicate = (res: Response) =>
    res.status(409).json({ error: { code: 'duplicate', message: 'There is already a category with this name.' } });

  r.post('/categories', wrap(async (req, res, repo) => {
    const parsed = categorySchema.safeParse(req.body);
    if (!parsed.success) return bad(res, parsed.error);
    try {
      return res.status(201).json(await repo.createBudgetCategory(parsed.data));
    } catch (err) {
      if (isDuplicate(err)) return duplicate(res);
      throw err;
    }
  }));

  r.put('/categories/:id', wrap(async (req, res, repo) => {
    const id = idOf(req);
    const parsed = categorySchema.safeParse(req.body);
    if (!parsed.success) return bad(res, parsed.error);
    try {
      const c = id ? await repo.updateBudgetCategory(id, parsed.data) : null;
      return c ? res.json(c) : notFound(res, 'Category');
    } catch (err) {
      if (isDuplicate(err)) return duplicate(res);
      throw err;
    }
  }));

  r.delete('/categories/:id', wrap(async (req, res, repo) => {
    const id = idOf(req);
    if (!id || !(await repo.deleteBudgetCategory(id))) return notFound(res, 'Category');
    res.status(204).end();
  }));

  r.post('/items', wrap(async (req, res, repo) => {
    const parsed = itemSchema.extend({ categoryId: z.number().int().positive() }).safeParse(req.body);
    if (!parsed.success) return bad(res, parsed.error);
    const { categoryId, ...input } = parsed.data;
    try {
      const item = await repo.createBudgetItem(categoryId, input);
      return item ? res.status(201).json(item) : notFound(res, 'Category');
    } catch (err) {
      if (/unique|duplicate/i.test(String(err))) return res.status(409).json({ error: { code: 'duplicate', message: 'That category already has a line with this name.' } });
      throw err;
    }
  }));

  r.get('/items/:id/history', wrap(async (req, res, repo) => {
    const id = idOf(req);
    const item = id ? (await repo.getBudgetPlan()).items.find((i) => i.id === id) : undefined;
    if (!item) return notFound(res);
    res.json({ item: { id: item.id, name: item.name, planned: item.planned }, months: await repo.budgetLineHistory(item.id) });
  }));

  r.put('/items/:id', wrap(async (req, res, repo) => {
    const id = idOf(req);
    const parsed = itemSchema.safeParse(req.body);
    if (!parsed.success) return bad(res, parsed.error);
    const item = id ? await repo.updateBudgetItem(id, parsed.data) : null;
    return item ? res.json(item) : notFound(res);
  }));

  r.delete('/items/:id', wrap(async (req, res, repo) => {
    const id = idOf(req);
    if (!id || !(await repo.deleteBudgetItem(id))) return notFound(res);
    res.status(204).end();
  }));

  // The spreadsheet arrives base64-encoded in JSON, so this route allows a larger body.
  r.post('/import', express.json({ limit: '5mb' }), wrap(async (req, res, repo) => {
    const parsed = z.object({ file: z.string().min(1, 'No file was sent') }).safeParse(req.body);
    if (!parsed.success) return bad(res, parsed.error);
    try {
      const plan = await parseBudgetWorkbook(Buffer.from(parsed.data.file, 'base64'));
      const result = await repo.replaceBudgetPlan(plan);
      res.json({ ok: true, ...result });
    } catch (err) {
      if (err instanceof BudgetParseError) return res.status(400).json({ error: { code: 'unreadable', message: err.message } });
      throw err;
    }
  }));

  return Object.assign(r, { view });
}
