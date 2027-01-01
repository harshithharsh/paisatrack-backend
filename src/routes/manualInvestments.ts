import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import { userRoute as wrap } from '../security/session.js';
import { livePricesOn, refreshUserPrices } from '../services/livePrices.js';
import { isValidRef, type PriceService } from '../services/prices.js';

const money = z.number().finite().min(0, 'Amounts cannot be negative').max(1e13, 'Amount is too large');
const day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/, 'Use a date like 2027-03-31').refine((d) => !Number.isNaN(Date.parse(`${d}T00:00:00Z`)), 'Not a real date');

/** Fixed deposit terms. Omitted on an edit keeps the current ones; null removes them. */
export const depositSchema = z.object({
  startDate: day.nullable().default(null),
  maturityDate: day,
  interestRate: z.number().finite().gt(0, 'Enter the interest rate in % a year').max(30, 'An interest rate above 30% a year looks wrong'),
}).refine((d) => !d.startDate || d.maturityDate > d.startDate, { path: ['maturityDate'], message: 'The maturity date must be after the start date' });

export const manualInvestmentSchema = z.object({
  name: z.string().trim().min(1, 'Name is required').max(120, 'Keep the name under 120 characters'),
  assetType: z.string().trim().min(1, 'Asset type is required').max(60, 'Keep the asset type under 60 characters'),
  quantity: z.number().finite().min(0, 'Quantity cannot be negative').nullable().default(null),
  investedAmount: money.nullable().default(null),
  currentValue: money,
  // Optional market price link. Leaving both out on an edit keeps the current link; null removes it.
  priceKind: z.enum(['stock', 'mf']).nullable().optional(),
  priceRef: z.string().trim().max(40).nullable().optional(),
  deposit: depositSchema.nullable().optional(),
}).superRefine((m, ctx) => {
  if (!m.priceKind) return;
  if (!m.priceRef || !isValidRef(m.priceKind, m.priceRef)) {
    ctx.addIssue({ code: 'custom', path: ['priceRef'], message: 'Pick a stock or fund from the list' });
  }
  if (!m.quantity || m.quantity <= 0) {
    ctx.addIssue({ code: 'custom', path: ['quantity'], message: 'Enter how many units you hold, so the value can follow the price' });
  }
});


/**
 * A newly linked investment gets its price straight away (a few seconds at most); if the source is down it keeps
 * the value you typed until the next refresh. Used by the API and by Rupa.
 */
export async function withLivePrice<T extends { id: number; priceKind: string | null }>(repo: Parameters<typeof refreshUserPrices>[0], prices: PriceService | undefined, m: T): Promise<T> {
  if (!prices || !m.priceKind || !(await livePricesOn(repo))) return m;
  if (!(await refreshUserPrices(repo, prices, m.id))) return m;
  return ((await repo.listManualInvestments()).find((x) => x.id === m.id) as unknown as T) ?? m;
}

/** CRUD for hand-entered investments. These are this app's own records; nothing is sent to INDmoney. */
export function manualInvestmentsRouter(prices?: PriceService): Router {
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

  const withPrice = <T extends { id: number; priceKind: string | null }>(repo: Parameters<typeof refreshUserPrices>[0], m: T) => withLivePrice(repo, prices, m);

  r.get('/', wrap(async (_req, res, repo) => res.json({ investments: await repo.listManualInvestments() })));

  r.post('/', wrap(async (req, res, repo) => {
    const parsed = manualInvestmentSchema.safeParse(req.body);
    if (!parsed.success) return invalid(res, parsed.error);
    const created = await repo.createManualInvestment(parsed.data);
    res.status(201).json(await withPrice(repo, created));
  }));

  r.put('/:id', wrap(async (req, res, repo) => {
    const id = idOf(req);
    if (!id) return notFound(res);
    const parsed = manualInvestmentSchema.safeParse(req.body);
    if (!parsed.success) return invalid(res, parsed.error);
    const updated = await repo.updateManualInvestment(id, parsed.data);
    return updated ? res.json(await withPrice(repo, updated)) : notFound(res);
  }));

  r.delete('/:id', wrap(async (req, res, repo) => {
    const id = idOf(req);
    if (!id || !(await repo.deleteManualInvestment(id))) return notFound(res);
    res.status(204).end();
  }));

  return r;
}
