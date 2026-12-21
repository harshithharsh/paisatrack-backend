import Anthropic from '@anthropic-ai/sdk';
import { Router, type Response } from 'express';
import { z } from 'zod';
import { logger } from '../logger.js';
import type { DataSource } from '../domain/types.js';
import { OWNER_ID, type UserRepository } from '../repositories/types.js';
import { userRoute as wrap } from '../security/session.js';
import { AttachmentError, claudeContent, geminiParts, readAttachments, withoutFileData, type ReadAttachment } from '../services/attachments.js';
import { BRIEF_KEY, BriefError, briefFacts, storedBrief, writeBrief, type Brief } from '../services/brief.js';
import { holdingsFacts } from '../services/holdingsFacts.js';
import { portfolioView, type PortfolioView } from '../services/portfolioView.js';
import { anthropicCreate, runAssistant, type CreateMessage } from '../services/assistant.js';
import { GeminiError, runGemini, type GeminiContent } from '../services/gemini.js';
import type { BudgetRouter } from './budget.js';
import type { GoalWriter } from './goals.js';
import type { PriceService } from '../services/prices.js';
import type { SecretBox } from '../security/crypto.js';
import { geminiProblem, readAssistantSettings } from './settings.js';

/** Files sent with the newest message: name and base64 bytes. Checked and converted on the server. */
const attachments = z.array(z.object({ name: z.string().trim().min(1).max(200), data: z.string().min(1) })).max(10).optional();

const claudeChat = z.object({
  attachments,
  // The conversation so far, exactly as the last reply returned it, plus the new user message at the end.
  messages: z.array(z.object({ role: z.enum(['user', 'assistant']), content: z.union([z.string(), z.array(z.any())]) })).min(1).max(400),
});
const geminiChat = z.object({
  attachments,
  messages: z.array(z.object({ role: z.enum(['user', 'model']), parts: z.array(z.record(z.any())).min(1) })).min(1).max(400),
});


/** The in-app assistant: records transactions and answers budget questions through Claude. */
export function assistantRouter({ budget, dataSource, createClient = anthropicCreate, geminiFetch = fetch, env = process.env, today = () => new Date(), box, owner, goals, prices }: {
  /** Stock and fund search and live prices, for holdings Rupa adds. */
  prices?: PriceService;
  /** The owner's data: other accounts without their own key use the owner's. */
  owner?: UserRepository;
  /** Lets Rupa read, add and change goals with the Goals page's rules. */
  goals?: GoalWriter;
  budget: BudgetRouter;
  dataSource: DataSource;
  createClient?: (apiKey: string) => CreateMessage;
  geminiFetch?: typeof fetch;
  env?: NodeJS.ProcessEnv;
  today?: () => Date;
  /** Decrypts the saved API keys. */
  box?: SecretBox;
}): Router {
  const r = Router();
  const fail = (res: Response, status: number, code: string, message: string) => {
    res.locals.logged = { error: code === 'rate_limited' || code === 'assistant_error' ? `${code}: ${message.slice(0, 300)}` : code };
    return res.status(status).json({ error: { code, message } });
  };

  const claudeFailure = (res: Response, err: unknown) => {
    if (err instanceof Anthropic.AuthenticationError) return fail(res, 400, 'bad_api_key', 'Anthropic didn’t accept the API key. The key on the PaisaTrack server needs replacing.');
    if (err instanceof Anthropic.PermissionDeniedError) return fail(res, 400, 'bad_api_key', 'The API key on the PaisaTrack server isn’t allowed to use this model.');
    if (err instanceof Anthropic.RateLimitError) return fail(res, 429, 'rate_limited', 'Too many requests right now. Try again in a minute.');
    if (err instanceof Anthropic.BadRequestError) return fail(res, 400, 'assistant_error', `Rupa couldn’t handle that: ${err.message}`);
    if (err instanceof Anthropic.APIConnectionError) return fail(res, 502, 'unreachable', 'Couldn’t reach Anthropic. Check your internet connection.');
    if (err instanceof Anthropic.APIError) return fail(res, 502, 'assistant_error', 'Rupa is unavailable right now. Try again shortly.');
    throw err;
  };

  r.post('/chat', wrap(async (req, res, repo) => {
    const settings = await readAssistantSettings(repo, env, box, owner);
    // One line per message: which provider and model, how long, and the outcome. Never the text or the key.
    const started = Date.now();
    const model = settings.provider === 'gemini' ? settings.gemini.model : settings.model;
    logger.info('assistant message received', { provider: settings.provider, model });
    res.on('finish', () => {
      const body = res.locals.logged as { changes?: number; error?: string } | undefined;
      logger.info('assistant message done', { provider: settings.provider, model, status: res.statusCode, ms: Date.now() - started, ...body });
    });
    // The conversation belongs to the provider that wrote it; after switching provider, start a new chat.
    const sentFor = (req.body as { provider?: unknown } | undefined)?.provider;
    if (sentFor !== undefined && sentFor !== settings.provider) {
      return fail(res, 409, 'provider_changed', 'Rupa was switched to another AI provider. Start a new chat.');
    }

    // Files are checked here, before anything is sent to the provider; a blocked file stops the whole message.
    const filesFor = (list: { name: string; data: string }[] | undefined): ReadAttachment[] | Response => {
      try {
        return readAttachments(list ?? []);
      } catch (err) {
        if (err instanceof AttachmentError) return fail(res, 400, 'unsupported_file', err.message);
        throw err;
      }
    };
    const textOf = (v: unknown) => (typeof v === 'string' ? v : '');
    // One read of the portfolio per turn, shared by get_overview and get_holdings, so their figures always agree.
    // A tool that changes something (adding an investment) clears it, so the next read is fresh.
    let portfolio: Promise<PortfolioView> | null = null;
    const sharedView = () => (portfolio ??= portfolioView(repo, dataSource));
    const dataChanged = () => {
      portfolio = null;
    };
    const overview = async () => briefFacts(repo, dataSource, budget, today(), await sharedView());
    const holdings = async (assetType?: string) => holdingsFacts(repo, dataSource, assetType, await sharedView());

    if (settings.provider === 'gemini') {
      const parsed = geminiChat.safeParse(req.body);
      if (!parsed.success) return fail(res, 400, 'invalid', 'Send the conversation as a list of messages');
      const history = parsed.data.messages as GeminiContent[];
      if (history[history.length - 1].role !== 'user') return fail(res, 400, 'invalid', 'The last message must be yours');
      if (!settings.gemini.apiKey) return fail(res, 409, 'no_api_key', 'Rupa isn’t set up yet: an AI key needs to be added on the PaisaTrack server.');
      if (!settings.gemini.model) return fail(res, 409, 'no_model', 'Rupa isn’t set up yet: a Gemini model needs to be chosen on the PaisaTrack server.');
      const files = filesFor(parsed.data.attachments);
      if (!Array.isArray(files)) return files;
      if (files.length) {
        const last = history[history.length - 1];
        history[history.length - 1] = { role: 'user', parts: geminiParts(last.parts.map((p) => textOf(p.text)).join('\n').trim(), files) };
      }
      try {
        const result = await runGemini({
          fetchFn: geminiFetch, apiKey: settings.gemini.apiKey, model: settings.gemini.model, notes: settings.notes, repo, budget, history, today: today(), overview, goals, prices, holdings, dataChanged,
        });
        res.locals.logged = { changes: result.changes.length };
        return res.json({ provider: 'gemini', ...result, messages: withoutFileData(result.messages) });
      } catch (err) {
        if (!(err instanceof GeminiError)) throw err;
        const p = geminiProblem(err);
        return fail(res, p.status, p.code, p.message);
      }
    }

    const parsed = claudeChat.safeParse(req.body);
    if (!parsed.success) return fail(res, 400, 'invalid', 'Send the conversation as a list of messages');
    const history = parsed.data.messages as Anthropic.Beta.BetaMessageParam[];
    if (history[history.length - 1].role !== 'user') return fail(res, 400, 'invalid', 'The last message must be yours');
    if (!settings.apiKey) return fail(res, 409, 'no_api_key', 'Rupa isn’t set up yet: an AI key needs to be added on the PaisaTrack server.');
    const files = filesFor(parsed.data.attachments);
    if (!Array.isArray(files)) return files;
    if (files.length) {
      const last = history[history.length - 1];
      const typed = typeof last.content === 'string' ? last.content : (last.content ?? []).map((b) => textOf((b as { text?: unknown }).text)).join('\n').trim();
      history[history.length - 1] = { role: 'user', content: claudeContent(typed, files) as unknown as Anthropic.Beta.BetaContentBlockParam[] };
    }

    try {
      const result = await runAssistant({
        create: createClient(settings.apiKey), model: settings.model, notes: settings.notes, repo, budget, history, today: today(), overview, goals, prices, holdings, dataChanged,
      });
      res.locals.logged = { changes: result.changes.length };
      res.json({ provider: 'anthropic', ...result, messages: withoutFileData(result.messages) });
    } catch (err) {
      return claudeFailure(res, err);
    }
  }));

  // The dashboard brief. GET returns the last one written; POST writes a new one (one model request) and keeps it.
  r.get('/brief', wrap(async (_req, res, repo) => res.json({ brief: await storedBrief(repo) })));

  r.post('/brief', wrap(async (_req, res, repo) => {
    const settings = await readAssistantSettings(repo, env, box, owner);
    const started = Date.now();
    const model = settings.provider === 'gemini' ? settings.gemini.model : settings.model;
    res.on('finish', () => {
      const body = res.locals.logged as { error?: string } | undefined;
      logger.info('assistant brief done', { provider: settings.provider, model, status: res.statusCode, ms: Date.now() - started, ...body });
    });
    if (settings.provider === 'gemini') {
      if (!settings.gemini.apiKey) return fail(res, 409, 'no_api_key', 'Rupa isn’t set up yet: an AI key needs to be added on the PaisaTrack server.');
      if (!settings.gemini.model) return fail(res, 409, 'no_model', 'Rupa isn’t set up yet: a Gemini model needs to be chosen on the PaisaTrack server.');
    } else if (!settings.apiKey) {
      return fail(res, 409, 'no_api_key', 'Rupa isn’t set up yet: an AI key needs to be added on the PaisaTrack server.');
    }
    const facts = await briefFacts(repo, dataSource, budget, today());
    if (!facts) return fail(res, 409, 'no_data', repo.userId === OWNER_ID ? 'There is nothing to brief yet. Sync INDmoney or add an investment first.' : 'There is nothing to brief yet. Add an investment first.');
    logger.info('assistant brief asked', { provider: settings.provider, model, figuresMs: Date.now() - started });
    try {
      const written = settings.provider === 'gemini'
        ? await writeBrief(facts, settings.notes, { provider: 'gemini', fetchFn: geminiFetch, apiKey: settings.gemini.apiKey!, model: settings.gemini.model! })
        : await writeBrief(facts, settings.notes, { provider: 'anthropic', create: createClient(settings.apiKey!), model: settings.model });
      const brief: Brief = { ...written, generatedAt: today().toISOString(), provider: settings.provider, model: model! };
      await repo.setSetting(BRIEF_KEY, JSON.stringify(brief));
      res.json({ brief });
    } catch (err) {
      if (err instanceof BriefError) return fail(res, 502, 'assistant_error', err.message);
      if (err instanceof GeminiError) {
        const p = geminiProblem(err);
        return fail(res, p.status, p.code, p.message);
      }
      return claudeFailure(res, err);
    }
  }));

  return r;
}
