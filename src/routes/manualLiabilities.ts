import { Router, type NextFunction, type Request, type Response } from 'express';
import { z } from 'zod';
import type { Repository } from '../repositories/types.js';

const isoDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD')
  .refine((d) => {
    const t = Date.parse(`${d}T00:00:00Z`);
    return Number.isFinite(t) && new Date(t).toISOString().startsWith(d);
  }, 'Not a real date');

export const manualLiabilitySchema = z.object({
  name: z.string().trim().min(1, 'Name is required').max(120, 'Keep the name under 120 characters'),
  kind: z.enum(['loan', 'credit_card', 'other'], { errorMap: () => ({ message: 'Pick loan, credit card or other' }) }),
  lender: z.string().trim().max(120).nullable().default(null).transform((v) => (v ? v : null)),
  amount: z.number().finite().min(0, 'Amount cannot be negative').max(1e13, 'Amount is too large'),
  dueDate: isoDate.nullable().default(null),
});

type Handler = (req: Request, res: Response) => Promise<unknown>;
const wrap = (fn: Handler) => (req: Request, res: Response, next: NextFunction) => fn(req, res).catch(next);

/** CRUD for hand-entered debts. These are this app's own records; nothing is sent to INDmoney. */
export function manualLiabilitiesRouter(repo: Repository): Router {
  const r = Router();
  const notFound = (res: Response) => res.status(404).json({ error: { code: 'not_found', message: 'Liability not found' } });
  const invalid = (res: Response, err: z.ZodError) =>
    res.status(400).json({ error: { code: 'invalid_liability', message: err.issues[0]?.message ?? 'Invalid liability', fields: err.flatten().fieldErrors } });
  const idOf = (req: Request) => {
    const id = Number(req.params.id);
    return Number.isInteger(id) && id > 0 ? id : null;
  };

  r.get('/', wrap(async (_req, res) => res.json({ liabilities: await repo.listManualLiabilities() })));

  r.post('/', wrap(async (req, res) => {
    const parsed = manualLiabilitySchema.safeParse(req.body);
    if (!parsed.success) return invalid(res, parsed.error);
    res.status(201).json(await repo.createManualLiability(parsed.data));
  }));

  r.put('/:id', wrap(async (req, res) => {
    const id = idOf(req);
    if (!id) return notFound(res);
    const parsed = manualLiabilitySchema.safeParse(req.body);
    if (!parsed.success) return invalid(res, parsed.error);
    const updated = await repo.updateManualLiability(id, parsed.data);
    return updated ? res.json(updated) : notFound(res);
  }));

  r.delete('/:id', wrap(async (req, res) => {
    const id = idOf(req);
    if (!id || !(await repo.deleteManualLiability(id))) return notFound(res);
    res.status(204).end();
  }));

  return r;
}
