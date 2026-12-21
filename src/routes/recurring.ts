import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import { parseStore, viewOf, type RecurringStore } from '../domain/recurring.js';
import type { UserRepository } from '../repositories/types.js';
import { userRoute as wrap } from '../security/session.js';
import { localToday } from './goals.js';

export const RECURRING_KEY = 'recurring';

const month = z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/, 'Use YYYY-MM');
const isoDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD')
  .refine((d) => {
    const t = Date.parse(`${d}T00:00:00Z`);
    return Number.isFinite(t) && new Date(t).toISOString().startsWith(d);
  }, 'Not a real date');
const amount = z.number().finite().positive('Enter an amount above zero').max(1e12, 'That amount is too large');

const itemSchema = z.object({
  direction: z.enum(['out', 'in']),
  name: z.string().trim().min(1, 'Name is required').max(120, 'Keep the name under 120 characters'),
  amount,
  day: z.number().int().min(1, 'Pick a day from 1 to 31').max(31, 'Pick a day from 1 to 31'),
});
const editSchema = itemSchema.omit({ direction: true });
const paySchema = z.object({ month, date: isoDate.optional(), amount: amount.optional() });

/** Monthly recurring payments, out and in, with this month's status, streak and total paid. */
export function recurringRouter(today: () => string = localToday): Router {
  const r = Router();
  const invalid = (res: Response, err: z.ZodError) => res.status(400).json({ error: { code: 'invalid', message: err.issues[0]?.message ?? 'Invalid input' } });
  const notFound = (res: Response) => res.status(404).json({ error: { code: 'not_found', message: 'Recurring payment not found' } });
  const idOf = (req: Request) => {
    const id = Number(req.params.id);
    return Number.isInteger(id) && id > 0 ? id : null;
  };
  const load = async (repo: UserRepository) => parseStore(await repo.getSetting(RECURRING_KEY));
  const save = (repo: UserRepository, s: RecurringStore) => repo.setSetting(RECURRING_KEY, JSON.stringify(s));
  const thisMonth = () => today().slice(0, 7);

  r.get('/', wrap(async (req, res, repo) => {
    const m = req.query.month === undefined ? { success: true as const, data: thisMonth() } : month.safeParse(req.query.month);
    if (!m.success) return invalid(res, m.error);
    const store = await load(repo);
    res.json({ month: m.data, items: store.items.map((i) => viewOf(i, m.data, today())) });
  }));

  r.post('/', wrap(async (req, res, repo) => {
    const parsed = itemSchema.safeParse(req.body);
    if (!parsed.success) return invalid(res, parsed.error);
    const store = await load(repo);
    const item = { id: store.nextId, ...parsed.data, since: thisMonth(), payments: [] };
    await save(repo, { nextId: store.nextId + 1, items: [...store.items, item] });
    res.status(201).json(viewOf(item, thisMonth(), today()));
  }));

  r.put('/:id', wrap(async (req, res, repo) => {
    const id = idOf(req);
    const parsed = editSchema.safeParse(req.body);
    if (!parsed.success) return invalid(res, parsed.error);
    const store = await load(repo);
    const item = store.items.find((i) => i.id === id);
    if (!item) return notFound(res);
    Object.assign(item, parsed.data);
    await save(repo, store);
    res.json(viewOf(item, thisMonth(), today()));
  }));

  r.delete('/:id', wrap(async (req, res, repo) => {
    const id = idOf(req);
    const store = await load(repo);
    if (!store.items.some((i) => i.id === id)) return notFound(res);
    await save(repo, { ...store, items: store.items.filter((i) => i.id !== id) });
    res.status(204).end();
  }));

  // Mark a month paid (out) or received (in). Defaults: today's date, the usual amount.
  r.post('/:id/payments', wrap(async (req, res, repo) => {
    const id = idOf(req);
    const parsed = paySchema.safeParse(req.body);
    if (!parsed.success) return invalid(res, parsed.error);
    const store = await load(repo);
    const item = store.items.find((i) => i.id === id);
    if (!item) return notFound(res);
    const p = { month: parsed.data.month, date: parsed.data.date ?? today(), amount: parsed.data.amount ?? item.amount };
    item.payments = [...item.payments.filter((x) => x.month !== p.month), p].sort((a, b) => a.month.localeCompare(b.month));
    await save(repo, store);
    res.json(viewOf(item, p.month, today()));
  }));

  // Undo a month's payment.
  r.delete('/:id/payments/:month', wrap(async (req, res, repo) => {
    const id = idOf(req);
    const m = month.safeParse(req.params.month);
    if (!m.success) return invalid(res, m.error);
    const store = await load(repo);
    const item = store.items.find((i) => i.id === id);
    if (!item) return notFound(res);
    item.payments = item.payments.filter((x) => x.month !== m.data);
    await save(repo, store);
    res.json(viewOf(item, m.data, today()));
  }));

  return r;
}
