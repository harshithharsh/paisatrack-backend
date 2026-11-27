import { Router } from 'express';
import { userRoute as wrap } from '../security/session.js';

/** Settings that are secrets or caches: never part of an export. */
const PRIVATE_SETTING = /api_key|token|secret|brief/i;
const SETTING_KEYS = ['consent:privacy', 'assistant:provider', 'assistant:model', 'assistant:gemini_model', 'assistant:notes', 'prices:live'];

/**
 * "Download my data": everything this account owns, as one JSON file (India's DPDP Act: the right to a summary of
 * your data). Only the signed-in person's own records; API keys and other secrets are left out.
 */
export function accountRouter(): Router {
  const r = Router();
  r.get('/export', wrap(async (_req, res, repo) => {
    const [plan, accounts, transactions, transfers, goals, investments, liabilities, rewards, settings] = await Promise.all([
      repo.getBudgetPlan(),
      repo.listBudgetAccounts(),
      repo.listBudgetTransactionsCreatedAfter('1970-01-01T00:00:00.000Z'),
      repo.listBudgetTransfersCreatedAfter('1970-01-01T00:00:00.000Z'),
      repo.listGoals(),
      repo.listManualInvestments(),
      repo.listManualLiabilities(),
      repo.listRewardPrograms(),
      Promise.all(SETTING_KEYS.filter((k) => !PRIVATE_SETTING.test(k)).map(async (k) => [k, await repo.getSetting(k)] as const)),
    ]);
    res.setHeader('Content-Disposition', `attachment; filename="paisatrack-data-${new Date().toISOString().slice(0, 10)}.json"`);
    res.json({
      exportedAt: new Date().toISOString(),
      budget: { categories: plan.categories, lines: plan.items, accounts, transactions, transfers },
      goals,
      investments,
      liabilities,
      rewards,
      settings: Object.fromEntries(settings.filter(([, v]) => v !== null)),
    });
  }));
  return r;
}
