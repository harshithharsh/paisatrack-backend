import { countedManualLiabilities } from '../services/loanStatus.js';
import { Router, type Request, type Response } from 'express';
import { z } from 'zod';
import { monthOf, plannedIn } from '../domain/budget.js';
import { amountCounting, availableDebts, computeGoalProgress, outstandingOn, overlaps, type Debt, type Goal, type GoalProgress } from '../domain/goals.js';
import type { DataSource } from '../domain/types.js';
import type { UserRepository } from '../repositories/types.js';
import { userRoute as wrap } from '../security/session.js';
import { paymentHistory, paymentsFor, receiptsFor } from '../services/goalReceipts.js';
import { editedSnapshot } from '../services/loanEdits.js';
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
  kind: z.enum(['save', 'payoff', 'receive']).default('save'),
  // Pay-off goals don't send a target: it is the outstanding on the linked debts when the goal starts.
  targetAmount: z.number().finite().positive('Target must be more than ₹0').max(1e13, 'Target is too large').optional(),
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
  liabilities: z
    .array(z.object({
      key: z.string().trim().regex(/^(indmoney:(loan|credit_card|other):.+|manual:\d+)$/, 'Unknown liability').max(200),
      name: z.string().trim().min(1).max(200),
      kind: z.enum(['loan', 'credit_card', 'other']),
    }))
    .max(50)
    .default([])
    .transform((xs) => [...new Map(xs.map((l) => [l.key, l])).values()]),
  budgetItemIds: z.array(z.number().int().positive()).max(50).default([]).transform((xs) => [...new Set(xs)]),
  /** Saving goals: reward programs whose ₹ estimate counts toward the goal. Left out on an edit = keep the goal's. */
  rewardIds: z.array(z.number().int().positive()).max(50).optional().transform((xs) => (xs ? [...new Set(xs)] : undefined)),
}).superRefine((g, ctx) => {
  if (g.kind === 'payoff') {
    if (!g.liabilities.length) ctx.addIssue({ code: 'custom', message: 'Pick at least one loan or card to pay off', path: ['liabilities'] });
    return;
  }
  if (g.targetAmount === undefined) ctx.addIssue({ code: 'custom', message: 'Target must be more than ₹0', path: ['targetAmount'] });
  if (g.kind === 'receive') {
    if (!g.budgetItemIds.length) ctx.addIssue({ code: 'custom', message: 'Pick the Budget income line the money comes in on', path: ['budgetItemIds'] });
    return;
  }
  if (g.assetTypes.length + g.holdings.length + (g.rewardIds?.length ?? 0) === 0) {
    ctx.addIssue({ code: 'custom', message: 'Pick at least one asset type, holding or reward program', path: ['assetTypes'] });
  }
});
type ParsedGoal = z.infer<typeof goalSchema>;

/** Today's date (YYYY-MM-DD) in the server's local time zone. */
export const localToday = () => new Date().toLocaleDateString('en-CA');


export type GoalResult =
  | { ok: true; goal: Goal }
  | { ok: false; status: number; code: string; message: string; fields?: Record<string, string[] | undefined> };
/** Reading and saving goals with the same rules as the Goals page, for other parts of the app (Rupa). */
export interface GoalWriter {
  list: (repo: UserRepository) => Promise<Record<string, unknown>>;
  create: (repo: UserRepository, body: unknown) => Promise<GoalResult>;
  update: (repo: UserRepository, id: number, body: unknown) => Promise<GoalResult>;
  /** Closes an achieved goal, freezing its final amount. Refused for a goal that isn't achieved yet. */
  close: (repo: UserRepository, id: number) => Promise<GoalResult>;
}
export type GoalsRouter = Router & { writer: GoalWriter };

export function goalsRouter({ dataSource, today = localToday }: {
  dataSource: DataSource;
  today?: () => string;
}): GoalsRouter {
  const r = Router();

  const invalidResult = (err: z.ZodError): GoalResult => ({
    ok: false, status: 400, code: 'invalid_goal', message: err.issues[0]?.message ?? 'Invalid goal', fields: err.flatten().fieldErrors,
  });
  const idOf = (req: Request) => {
    const id = Number(req.params.id);
    return Number.isInteger(id) && id > 0 ? id : null;
  };

  // Goals see the same holdings as the rest of the app: INDmoney plus manual investments.
  const holdingsNow = async (repo: UserRepository) => {
    const view = await portfolioView(repo, dataSource);
    return view.available ? view.holdings : null;
  };
  const debtsNow = async (repo: UserRepository): Promise<Debt[]> => {
    const [snap, manual] = await Promise.all([repo.latestSnapshot(dataSource).then((s) => editedSnapshot(repo, s)), countedManualLiabilities(repo)]);
    return availableDebts(snap?.liabilities?.items ?? [], manual);
  };

  /**
   * The goal as stored. A pay-off goal's target is what its debts owe right now and its start is ₹0 paid;
   * a saving goal's start is what already counts. Returns an error message when a pay-off goal has nothing to clear.
   */
  const prepare = async (repo: UserRepository, g: ParsedGoal) => {
    const budgetItemIds = g.kind !== 'save' ? g.budgetItemIds : [];
    if (g.kind === 'payoff') {
      const { outstanding } = outstandingOn(g, await debtsNow(repo));
      if (!outstanding) return { error: 'Those debts have nothing outstanding to pay off.' } as const;
      const input = { ...g, targetAmount: outstanding, assetTypes: [], holdings: [], budgetItemIds, rewardIds: [] };
      return { input, baseline: { startAmount: 0, startDate: today() } } as const;
    }
    if (g.kind === 'receive') {
      // Money to collect starts counting from the 1st of this month, so anything already received this month counts.
      const input = { ...g, targetAmount: g.targetAmount!, assetTypes: [], holdings: [], liabilities: [], budgetItemIds, rewardIds: [] };
      return { input, baseline: { startAmount: 0, startDate: `${today().slice(0, 7)}-01` } } as const;
    }
    const input = { ...g, targetAmount: g.targetAmount!, liabilities: [], budgetItemIds };
    const [held, programs] = await Promise.all([holdingsNow(repo), validRewards(repo, g.rewardIds ?? [])]);
    const saved = { ...input, rewardIds: programs.map((p) => p.id) };
    return { input: saved, baseline: { startAmount: amountCounting(saved, held, programs), startDate: today() } } as const;
  };

  /** The reward programs with these ids that belong to this user (others are dropped). */
  const validRewards = async (repo: UserRepository, ids: number[]) =>
    ids.length ? (await repo.listRewardPrograms()).filter((p) => ids.includes(p.id)) : [];

  /** For pay-off goals linked to Budget lines: the lines' monthly plan and what was recorded this month. */
  const withBudget = async (repo: UserRepository, progress: GoalProgress[]): Promise<GoalProgress[]> => {
    if (!progress.some((p) => p.kind !== 'save' && p.budgetItemIds.length)) return progress;
    const [{ items }, txns] = await Promise.all([repo.getBudgetPlan(), repo.listBudgetTransactions(monthOf(new Date(`${today()}T12:00:00`)))]);
    return progress.map((p) => {
      if (p.kind === 'save' || !p.budgetItemIds.length) return p;
      const lines = items
        .filter((i) => p.budgetItemIds.includes(i.id))
        .map((i) => ({
          id: i.id, name: i.name, planned: plannedIn(i, monthOf(new Date(`${today()}T12:00:00`))),
          paidThisMonth: Math.round(txns.filter((t) => t.itemId === i.id).reduce((a, t) => a + t.amount, 0) * 100) / 100,
        }));
      if (!lines.length) return p;
      const sum = (k: 'planned' | 'paidThisMonth') => Math.round(lines.reduce((a, l) => a + l[k], 0) * 100) / 100;
      return { ...p, budget: { lines, planned: sum('planned'), paidThisMonth: sum('paidThisMonth') } };
    });
  };

  /** Every goal with its progress, plus what a goal can count (asset types, holdings, debts, Budget lines). */
  const list = async (repo: UserRepository) => {
    const [stored, view, debts, { categories, items }, programs] = await Promise.all([
      repo.listGoals(), portfolioView(repo, dataSource), debtsNow(repo), repo.getBudgetPlan(), repo.listRewardPrograms(),
    ]);
    const snap = view.snapshot;
    const holdings = view.available ? view.holdings : null;
    // Goals saved before any sync (or before baselines existed) get their baseline on first sight of data.
    const goals: Goal[] = [];
    for (const g of stored) {
      if (g.kind === 'save' && g.startAmount === null && holdings && !g.closedAt) {
        goals.push((await repo.updateGoal(g.id, g, { startAmount: amountCounting(g, holdings, programs), startDate: g.startDate })) ?? g);
      } else goals.push(g);
    }
    return {
      dataSource,
      asOf: snap?.capturedAt ?? null,
      basis: 'Current value of INR holdings in the chosen asset types, from the latest INDmoney sync. Monthly amount assumes no investment returns.',
      goals: await withBudget(repo, await Promise.all(goals.map(async (g) => {
        if (g.kind === 'payoff') {
          const paid = await paymentHistory(repo, g, today());
          const p = computeGoalProgress(g, holdings, today(), debts, paid?.total ?? null);
          return paid ? { ...p, payments: paid.months } : p;
        }
        if (g.kind !== 'receive') return computeGoalProgress(g, holdings, today(), debts, null, programs);
        const { total, schedule } = await receiptsFor(repo, g, today());
        return { ...computeGoalProgress(g, holdings, today(), debts, total), schedule };
      }))),
      overlappingAssetTypes: overlaps(goals.filter((g) => !g.closedAt && g.enabled), holdings),
      availableAssetTypes: view.allocation.map((a) => ({ assetType: a.assetType, currentValue: a.currentValue })),
      availableHoldings:
        holdings
          ?.filter((h) => h.currency === 'INR' && h.currentValue !== null)
          .map((h) => ({ key: h.id, name: h.assetName, assetType: h.assetType, broker: h.broker, currentValue: h.currentValue }))
          .sort((a, b) => b.currentValue! - a.currentValue!) ?? [],
      availableLiabilities: debts,
      // Reward programs a saving goal can count, at your ₹ estimate.
      availableRewards: programs.map((p) => ({ id: p.id, name: p.name, points: p.points, value: p.value })),
      // Budget lines a goal can link: expense lines for pay-off goals (Debt Repayment first), income lines for money to receive.
      availableBudgetLines: items
        .map((i) => {
          const c = categories.find((x) => x.id === i.categoryId);
          return { id: i.id, name: i.name, planned: plannedIn(i, monthOf(new Date(`${today()}T12:00:00`))), category: c?.name ?? '', kind: c?.kind ?? 'expense' };
        })
        .sort((a, b) => Number(/debt|emi|loan/i.test(b.category)) - Number(/debt|emi|loan/i.test(a.category))),
    };
  };

  /** Creates a goal from an API body (the Goals page and Rupa both use this). */
  const create = async (repo: UserRepository, body: unknown): Promise<GoalResult> => {
    const parsed = goalSchema.safeParse(body);
    if (!parsed.success) return invalidResult(parsed.error);
    const prepared = await prepare(repo, parsed.data);
    if ('error' in prepared) return { ok: false, status: 400, code: 'nothing_to_pay', message: prepared.error ?? 'Nothing to pay off' };
    return { ok: true, goal: await repo.createGoal(prepared.input, prepared.baseline) };
  };

  /** Replaces a goal's settings from an API body (the Goals page and Rupa both use this). */
  const update = async (repo: UserRepository, id: number, body: unknown): Promise<GoalResult> => {
    const notFound = { ok: false, status: 404, code: 'not_found', message: 'Goal not found' } as const;
    const parsed = goalSchema.safeParse(body);
    if (!parsed.success) return invalidResult(parsed.error);
    const existing = (await repo.listGoals()).find((g) => g.id === id);
    if (!existing) return notFound;
    if (existing.closedAt) return { ok: false, status: 409, code: 'closed', message: 'Reopen this goal before editing it.' };
    // Changing what counts toward a goal restarts its pace (and a pay-off goal's target) from today.
    const sameSet = (a: string[], b: string[]) => a.length === b.length && a.every((x) => b.includes(x));
    // An edit that doesn't mention reward programs (an older app) keeps the goal's.
    const sent = { ...parsed.data, rewardIds: parsed.data.rewardIds ?? existing.rewardIds ?? [] };
    const g = sent.kind === 'receive' ? { ...sent, assetTypes: [], holdings: [], liabilities: [] } : sent;
    const sameCounted =
      existing.kind === g.kind &&
      sameSet(existing.assetTypes, g.kind === 'payoff' ? [] : g.assetTypes) &&
      sameSet(existing.holdings.map((h) => h.key), g.kind === 'payoff' ? [] : g.holdings.map((h) => h.key)) &&
      sameSet(existing.liabilities.map((l) => l.key), g.kind === 'payoff' ? g.liabilities.map((l) => l.key) : []) &&
      sameSet((existing.rewardIds ?? []).map(String), g.kind === 'save' ? g.rewardIds.map(String) : []);
    let goal;
    if (sameCounted) {
      // A pay-off goal keeps the target it started with; only the name, date and Budget links change.
      const targetAmount = g.kind === 'payoff' ? existing.targetAmount : g.targetAmount!;
      goal = await repo.updateGoal(id, {
        ...g, targetAmount, assetTypes: g.kind === 'payoff' ? [] : g.assetTypes, holdings: g.kind === 'payoff' ? [] : g.holdings,
        liabilities: g.kind === 'payoff' ? g.liabilities : [], budgetItemIds: g.kind !== 'save' ? g.budgetItemIds : [],
        rewardIds: g.kind === 'save' ? existing.rewardIds ?? [] : [],
      });
    } else {
      const prepared = await prepare(repo, g);
      if ('error' in prepared) return { ok: false, status: 400, code: 'nothing_to_pay', message: prepared.error ?? 'Nothing to pay off' };
      goal = await repo.updateGoal(id, prepared.input, prepared.baseline);
    }
    return goal ? { ok: true, goal } : notFound;
  };

  /** Closes an achieved goal (the Goals page and Rupa both use this). */
  const close = async (repo: UserRepository, id: number): Promise<GoalResult> => {
    const goal = (await repo.listGoals()).find((g) => g.id === id);
    if (!goal) return { ok: false, status: 404, code: 'not_found', message: 'Goal not found' };
    if (goal.closedAt) return { ok: false, status: 409, code: 'already_closed', message: 'This goal is already closed.' };
    // Receive and pay-off goals count what was recorded on their Budget lines, as the Goals page shows them.
    const fromBudget = goal.kind === 'receive' ? (await receiptsFor(repo, goal, today())).total
      : goal.kind === 'payoff' ? await paymentsFor(repo, goal, today()) : null;
    // A paused goal that reached its target can be closed too: judge it as if it were tracked.
    const progress = computeGoalProgress({ ...goal, enabled: true }, await holdingsNow(repo), today(), await debtsNow(repo), fromBudget, await repo.listRewardPrograms());
    if (progress.status !== 'achieved') {
      return { ok: false, status: 409, code: 'not_achieved', message: 'Only an achieved goal can be closed. Delete it instead if you no longer need it.' };
    }
    const closed = await repo.setGoalClosed(goal.id, { closedAmount: progress.currentAmount! });
    return closed ? { ok: true, goal: closed } : { ok: false, status: 404, code: 'not_found', message: 'Goal not found' };
  };

  const send = (res: Response, r: GoalResult, created = false) =>
    r.ok
      ? res.status(created ? 201 : 200).json(r.goal)
      : res.status(r.status).json({ error: { code: r.code, message: r.message, ...(r.fields ? { fields: r.fields } : {}) } });

  r.get('/', wrap(async (_req, res, repo) => {
    res.json(await list(repo));
  }));

  r.post('/', wrap(async (req, res, repo) => send(res, await create(repo, req.body), true)));

  r.put('/order', wrap(async (req, res, repo) => {
    const parsed = z.object({ ids: z.array(z.number().int().positive()).max(500) }).safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: { code: 'invalid', message: 'Send { "ids": [goal ids in order] }' } });
    const ids = [...new Set(parsed.data.ids)];
    const known = new Set((await repo.listGoals()).map((g) => g.id));
    if (ids.some((id) => !known.has(id))) return res.status(404).json({ error: { code: 'not_found', message: 'Goal not found' } });
    await repo.reorderGoals(ids);
    res.json(await list(repo));
  }));

  r.put('/:id', wrap(async (req, res, repo) => {
    const id = idOf(req);
    if (!id) return res.status(404).json({ error: { code: 'not_found', message: 'Goal not found' } });
    send(res, await update(repo, id, req.body));
  }));

  r.post('/:id/close', wrap(async (req, res, repo) => {
    const id = idOf(req);
    if (!id) return res.status(404).json({ error: { code: 'not_found', message: 'Goal not found' } });
    send(res, await close(repo, id));
  }));

  r.patch('/:id/enabled', wrap(async (req, res, repo) => {
    const id = idOf(req);
    const parsed = z.object({ enabled: z.boolean() }).safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: { code: 'invalid', message: 'Send { "enabled": true | false }' } });
    const goal = id ? (await repo.listGoals()).find((g) => g.id === id) : undefined;
    if (!goal) return res.status(404).json({ error: { code: 'not_found', message: 'Goal not found' } });
    if (goal.closedAt) return res.status(409).json({ error: { code: 'closed', message: 'A closed goal cannot be switched on or off.' } });
    res.json(await repo.setGoalEnabled(id!, parsed.data.enabled));
  }));

  r.post('/:id/reopen', wrap(async (req, res, repo) => {
    const id = idOf(req);
    const goal = id ? await repo.setGoalClosed(id, null) : null;
    if (!goal) return res.status(404).json({ error: { code: 'not_found', message: 'Goal not found' } });
    res.json(goal);
  }));

  r.delete('/:id', wrap(async (req, res, repo) => {
    const id = idOf(req);
    if (!id || !(await repo.deleteGoal(id))) {
      return res.status(404).json({ error: { code: 'not_found', message: 'Goal not found' } });
    }
    res.status(204).end();
  }));

  return Object.assign(r, { writer: { list, create, update, close } });
}
