import { Router, type NextFunction, type Request, type Response } from 'express';
import { z } from 'zod';
import type { Repository } from '../repositories/types.js';

const money = z.number().finite().min(0, 'Amounts cannot be negative').max(1e13, 'Amount is too large');

export const manualInvestmentSchema = z.object({
  name: z.string().trim().min(1, 'Name is required').max(120, 'Keep the name under 120 characters'),
  assetType: z.string().trim().min(1, 'Asset type is required').max(60, 'Keep the asset type under 60 characters'),
  quantity: z.number().finite().min(0, 'Quantity cannot be negative').nullable().default(null),
  investedAmount: money.nullable().default(null),
  currentValue: money,
});

type Handler = (req: Request, res: Response) => Promise<unknown>;
const wrap = (fn: Handler) => (req: Request, res: Response, next: NextFunction) => fn(req, res).catch(next);

/** CRUD for hand-entered investments. These are this app's own records; nothing is sent to INDmoney. */
export function manualInvestmentsRouter(repo: Repository): Router {
  const r = Router();
  const notFound = (res: Response) => res.status(404).json({ error: { code: 'not_found', message: 'Investment not found' } });
  const invalid = (res: Response, err: z.ZodError) =>
    res.status(400).json({
      error: { code: 'invalid_investment', message: err.issues[0]?.message ?? 'Invalid investment', fields: err.flatten().fieldErrors },
    });
  const idOf = (req: Request) => {
    const id = Number(req.params.id);
    return Number.isInteger(id) && id > 0 ? id : null;
  };

  r.get('/', wrap(async (_req, res) => res.json({ investments: await repo.listManualInvestments() })));

  r.post('/', wrap(async (req, res) => {
    const parsed = manualInvestmentSchema.safeParse(req.body);
    if (!parsed.success) return invalid(res, parsed.error);
    res.status(201).json(await repo.createManualInvestment(parsed.data));
  }));

  r.put('/:id', wrap(async (req, res) => {
    const id = idOf(req);
    if (!id) return notFound(res);
    const parsed = manualInvestmentSchema.safeParse(req.body);
    if (!parsed.success) return invalid(res, parsed.error);
    const updated = await repo.updateManualInvestment(id, parsed.data);
    return updated ? res.json(updated) : notFound(res);
  }));

  r.delete('/:id', wrap(async (req, res) => {
    const id = idOf(req);
    if (!id || !(await repo.deleteManualInvestment(id))) return notFound(res);
    res.status(204).end();
  }));

  return r;
}
