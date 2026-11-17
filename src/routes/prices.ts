import { Router } from 'express';
import { z } from 'zod';
import { userRoute as wrap } from '../security/session.js';
import { LIVE_PRICES_KEY, livePricesOn, refreshUserPrices } from '../services/livePrices.js';
import type { PriceService } from '../services/prices.js';

/** Search for a stock or fund to link, and the per-user Live prices switch. */
export function pricesRouter(prices: PriceService): Router {
  const r = Router();

  r.get('/search', wrap(async (req, res) => {
    const q = typeof req.query.q === 'string' ? req.query.q : '';
    res.json({ results: await prices.search(q) });
  }));

  r.get('/settings', wrap(async (_req, res, repo) => res.json({ live: await livePricesOn(repo) })));

  r.put('/settings', wrap(async (req, res, repo) => {
    const parsed = z.object({ live: z.boolean() }).safeParse(req.body);
    if (!parsed.success) return res.status(400).json({ error: { code: 'invalid_settings', message: 'live must be true or false' } });
    await repo.setSetting(LIVE_PRICES_KEY, parsed.data.live ? 'on' : 'off');
    if (parsed.data.live) await refreshUserPrices(repo, prices);
    res.json({ live: parsed.data.live });
  }));

  return r;
}
