import { Router, type NextFunction, type Request, type Response } from 'express';
import { z } from 'zod';
import { amountCounting, computeGoalProgress, overlaps, type Goal } from '../domain/goals.js';
import type { DataSource } from '../domain/types.js';
import type { Repository } from '../repositories/types.js';
import { portfolioView } from '../services/portfolioView.js';

const isoDate = z
  .string()
  .regex(/^\d{4}-\d{2}-\d{2}$/, 'Use YYYY-MM-DD')
  .refine((d) => {
    const t = Date.parse(`${d}T00:00:00Z`);
    return Number.isFinite(t) && new Date(t).toISOString().startsWith(d);
  }, 'Not a real date')
  .refine((d) => d >= '2000-01-01' && d <= '2200-12-31', 'Date out of range');

export const goalSchema = z.object({
  name: z.string().trim().min(1, 'Name is required').max(80, 'Keep the name under 80 characters'),
  targetAmount: z.number().finite().positive('Target must be more than ₹0').max(1e13, 'Target is too large'),
  targetDate: isoDate,
  assetTypes: z
    .array(z.string().trim().min(1).max(60))
    .max(30)
    .default([])
    .transform((xs) => [...new Set(xs)]),
  holdings: z
    .array(z.object({ key: z.string().trim().min(1).max(64), name: z.string().trim().min(1).max(200), assetType: z.string().trim().min(1).max(60) }))
    .max(100)
    .default([])
    .transform((xs) => [...new Map(xs.map((h) => [h.key, h])).values()]),
}).refine((g) => g.assetTypes.length + g.holdings.length > 0, {
  message: 'Pick at least one asset type or holding',
  path: ['assetTypes'],
});

/** Today's date (YYYY-MM-DD) in the server's local time zone. */
export const localToday = () => new Date().toLocaleDateString('en-CA');

type Handler = (req: Request, res: Response) => Promise<unknown>;
const wrap = (fn: Handler) => (req: Request, res: Response, next: NextFunction) => fn(req, res).catch(next);

export function goalsRouter({ repo, dataSource, today = localToday }: {
  repo: Repository;
  dataSource: DataSource;
  today?: () => string;
}): Router {
  const r = Router();

  const invalid = (res: Response, err: z.ZodError) =>
    res.status(400).json({
      error: { code: 'invalid_goal', message: err.issues[0]?.message ?? 'Invalid goal', fields: err.flatten().fieldErrors },
    });
  const idOf = (req: Request) => {
    const id = Number(req.params.id);
    return Number.isInteger(id) && id > 0 ? id : null;
  };

  // Goals see the same holdings as the rest of the app: INDmoney plus manual investments.
  const holdingsNow = async () => {
    const view = await portfolioView(repo, dataSource);
    return view.available ? view.holdings : null;
  };

  r.get('/', wrap(async (_req, res) => {
    const [stored, view] = await Promise.all([repo.listGoals(), portfolioView(repo, dataSource)]);
    const snap = view.snapshot;
    const holdings = view.available ? view.holdings : null;
    // Goals saved before any sync (or before baselines existed) get their baseline on first sight of data.
    const goals: Goal[] = [];
    for (const g of stored) {
      if (g.startAmount === null && holdings && !g.closedAt) {
        goals.push((await repo.updateGoal(g.id, g, { startAmount: amountCounting(g, holdings), startDate: g.startDate })) ?? g);
      } else goals.push(g);
    }
    res.json({
      dataSource,
      asOf: snap?.capturedAt ?? null,
      basis: 'Current value of INR holdings in the chosen asset types, from the latest INDmoney sync. Monthly amount assumes no investment returns.',
      goals: goals.map((g) => computeGoalProgress(g, holdings, today())),
      overlappingAssetTypes: overlaps(goals.filter((g) => !g.closedAt && g.enabled), holdings),
      availableAssetTypes: view.allocation.map((a) => ({ assetType: a.assetType, currentValue: a.currentValue })),
      availableHoldings:
        holdings
          ?.filter((h) => h.currency === 'INR' && h.currentValue !== null)
          .map((h) => ({ key: h.id, name: h.assetName, assetType: h.assetType, broker: h.broker, currentValue: h.currentValue }))
          .sort((a, b) => b.currentValue! - a.currentValue!) ?? [],
    });
  }));

  r.post('/', wrap(async (req, res) => {
    const parsed = goalSchema.safeParse(req.body);
    if (!parsed.success) return invalid(res, parsed.error);
    const baseline = { startAmount: amountCounting(parsed.data, await holdingsNow()), startDate: today() };
    res.status(201).json(await repo.createGoal(parsed.data, baseline));
  }));

  r.put('/:id', wrap(async (req, res) => {
    const id = idOf(req);
    if (!id) return res.status(404).json({ error: { code: 'not_found', message: 'Goal not found' } });
    const parsed = goalSchema.safeParse(req.body);
    if (!parsed.success) return invalid(res, parsed.error);
    const existing = (await repo.listGoals()).find((g) => g.id === id);
    if (!existing) return res.status(404).json({ error: { code: 'not_found', message: 'Goal not found' } });
    if (existing.closedAt) return res.status(409).json({ error: { code: 'closed', message: 'Reopen this goal before editing it.' } });
    // Changing what counts toward a goal restarts its pace from today's amount.
    const sameSet = (a: string[], b: string[]) => a.length === b.length && a.every((x) => b.includes(x));
    const sameCounted =
      sameSet(existing.assetTypes, parsed.data.assetTypes) &&
      sameSet(existing.holdings.map((h) => h.key), parsed.data.holdings.map((h) => h.key));
    const baseline = sameCounted ? undefined : { startAmount: amountCounting(parsed.data, await holdingsNow()), startDate: today() };
    const goal = await repo.updateGoal(id, parsed.data, baseline);
    if (!goal) return res.status(404).json({ error: { code: 'not_found', message: 'Goal not found' } });
    res.json(goal);
  }));

  r.post('/:id/close', wrap(async (req, res) => {
    const id = idOf(req);
    const goal = id ? (await repo.listGoals()).find((g) => g.id === id) : undefined;
    if (!goal) return res.status(404).json({ error: { code: 'not_found', message: 'Goal not found' } });
    if (goal.closedAt) return res.status(409).json({ error: { code: 'already_closed', message: 'This goal is already closed.' } });
    const progress = computeGoalProgress(goal, await holdingsNow(), today());
    if (progress.status !== 'achieved') {
      return res.status(409).json({
        error: { code: 'not_achieved', message: 'Only an achieved goal can be closed. Delete it instead if you no longer need it.' },
      });
    }
    res.json(await repo.setGoalClosed(goal.id, { closedAmount: progress.currentAmount! }));
  }));

  r.patch('/:id/enabled', wrap(async (req, res) => {
    const id = idOf(req);
    const parsed = z.object({ enabled: z.boolean() }).safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: { code: 'invalid', message: 'Send { "enabled": true | false }' } });
    const goal = id ? (await repo.listGoals()).find((g) => g.id === id) : undefined;
    if (!goal) return res.status(404).json({ error: { code: 'not_found', message: 'Goal not found' } });
    if (goal.closedAt) return res.status(409).json({ error: { code: 'closed', message: 'A closed goal cannot be switched on or off.' } });
    res.json(await repo.setGoalEnabled(id!, parsed.data.enabled));
  }));

  r.post('/:id/reopen', wrap(async (req, res) => {
    const id = idOf(req);
    const goal = id ? await repo.setGoalClosed(id, null) : null;
    if (!goal) return res.status(404).json({ error: { code: 'not_found', message: 'Goal not found' } });
    res.json(goal);
  }));

  r.delete('/:id', wrap(async (req, res) => {
    const id = idOf(req);
    if (!id || !(await repo.deleteGoal(id))) {
      return res.status(404).json({ error: { code: 'not_found', message: 'Goal not found' } });
    }
    res.status(204).end();
  }));

  return r;
}
