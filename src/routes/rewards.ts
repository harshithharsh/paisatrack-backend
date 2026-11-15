import { Router, type NextFunction, type Request, type Response } from 'express';
import { z } from 'zod';
import type { Repository } from '../repositories/types.js';
import { localToday } from './goals.js';

const isoDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD')
  .refine((d) => {
    const t = Date.parse(`${d}T00:00:00Z`);
    return Number.isFinite(t) && new Date(t).toISOString().startsWith(d);
  }, 'Not a real date');

const programSchema = z.object({
  name: z.string().trim().min(1, 'Name is required').max(120, 'Keep the name under 120 characters'),
  points: z.number().finite().min(0, 'Points cannot be negative').max(1e12, 'That is a lot of points'),
  value: z.number().finite().min(0, 'Value cannot be negative').max(1e12).nullable().default(null),
  expiresOn: isoDate.nullable().default(null),
});

const entrySchema = z.object({
  date: isoDate,
  points: z.number().finite().refine((n) => n !== 0, 'Enter the points earned or used').refine((n) => Math.abs(n) <= 1e12, 'That is a lot of points'),
  note: z.string().trim().max(200).nullable().default(null).transform((v) => (v ? v : null)),
  expiresOn: isoDate.nullable().default(null),
});

type Handler = (req: Request, res: Response) => Promise<unknown>;
const wrap = (fn: Handler) => (req: Request, res: Response, next: NextFunction) => fn(req, res).catch(next);

/** Loyalty and reward points. Tracked for their value and expiry only; never added to money totals. */
export function rewardsRouter(repo: Repository, today: () => string = localToday): Router {
  const r = Router();
  const notFound = (res: Response) => res.status(404).json({ error: { code: 'not_found', message: 'Reward program not found' } });
  const invalid = (res: Response, err: z.ZodError) => res.status(400).json({ error: { code: 'invalid', message: err.issues[0]?.message ?? 'Invalid input' } });
  const duplicate = (res: Response) => res.status(409).json({ error: { code: 'duplicate', message: 'You already track a program with that name.' } });
  const isDuplicate = (err: unknown) => /unique|duplicate/i.test(String(err));
  const idOf = (req: Request) => {
    const id = Number(req.params.id);
    return Number.isInteger(id) && id > 0 ? id : null;
  };

  r.get('/', wrap(async (_req, res) => res.json({ programs: await repo.listRewardPrograms() })));

  r.post('/', wrap(async (req, res) => {
    const parsed = programSchema.safeParse(req.body);
    if (!parsed.success) return invalid(res, parsed.error);
    try {
      return res.status(201).json(await repo.createRewardProgram(parsed.data, today()));
    } catch (err) {
      if (isDuplicate(err)) return duplicate(res);
      throw err;
    }
  }));

  r.put('/:id', wrap(async (req, res) => {
    const id = idOf(req);
    const parsed = programSchema.safeParse(req.body);
    if (!parsed.success) return invalid(res, parsed.error);
    try {
      const p = id ? await repo.updateRewardProgram(id, parsed.data, today()) : null;
      return p ? res.json(p) : notFound(res);
    } catch (err) {
      if (isDuplicate(err)) return duplicate(res);
      throw err;
    }
  }));

  r.delete('/:id', wrap(async (req, res) => {
    const id = idOf(req);
    if (!id || !(await repo.deleteRewardProgram(id))) return notFound(res);
    res.status(204).end();
  }));

  r.post('/:id/entries', wrap(async (req, res) => {
    const id = idOf(req);
    const parsed = entrySchema.safeParse(req.body);
    if (!parsed.success) return invalid(res, parsed.error);
    const p = id ? await repo.addRewardEntry(id, parsed.data) : null;
    if (p === 'insufficient') return res.status(400).json({ error: { code: 'insufficient', message: "That's more points than this program has." } });
    return p ? res.status(201).json(p) : notFound(res);
  }));

  return r;
}
