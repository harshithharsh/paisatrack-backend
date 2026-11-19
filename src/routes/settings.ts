import { Router } from 'express';
import { z } from 'zod';
import { OWNER_ID, type UserRepository } from '../repositories/types.js';
import { userRoute as wrap } from '../security/session.js';
import type { SecretBox } from '../security/crypto.js';
import { defaultGeminiModel, GeminiError, listGeminiModels } from '../services/gemini.js';

/** Where the assistant's settings live (this app's own secrets table; keys are never sent to the browser in full). */
export const SETTING_KEYS = {
  provider: 'assistant:provider',
  apiKey: 'assistant:anthropic_api_key',
  model: 'assistant:model',
  geminiApiKey: 'assistant:gemini_api_key',
  geminiModel: 'assistant:gemini_model',
  notes: 'assistant:notes',
} as const;

export const PROVIDERS = ['anthropic', 'gemini'] as const;
export type Provider = (typeof PROVIDERS)[number];

export const ASSISTANT_MODELS = [
  { id: 'claude-opus-5-5', label: 'Claude Opus 5.5', note: 'Most capable (default)' },
  { id: 'claude-sonnet-5-5', label: 'Claude Sonnet 5.5', note: 'About half the cost' },
  { id: 'claude-haiku-5-5', label: 'Claude Haiku 5.5', note: 'Cheapest, for simple entries' },
] as const;
export type AssistantModel = (typeof ASSISTANT_MODELS)[number]['id'];
export const DEFAULT_MODEL: AssistantModel = 'claude-opus-5-5';

type KeySource = 'settings' | 'environment' | 'shared' | null;

export interface AssistantSettings {
  provider: Provider;
  apiKey: string | null;
  apiKeySource: KeySource;
  model: AssistantModel;
  gemini: { apiKey: string | null; apiKeySource: KeySource; model: string | null };
  notes: string;
}

/** Saves an API key, encrypted when an encryption key is configured. */
export async function saveApiKey(repo: UserRepository, key: string, value: string, box?: SecretBox) {
  await repo.setSetting(key, box ? box.encrypt(value) : value);
}

/** Reads an API key. A key saved before encryption was set up is encrypted now, in place. */
async function readApiKey(repo: UserRepository, key: string, box?: SecretBox): Promise<string | null> {
  const stored = await repo.getSetting(key);
  if (stored === null || !box) return stored;
  if (stored.startsWith('v1:')) {
    try {
      return box.decrypt(stored);
    } catch {
      return null; // encrypted with a different key: treat as not set
    }
  }
  await saveApiKey(repo, key, stored, box);
  return stored;
}

/**
 * A key typed in Settings wins. Otherwise the owner falls back to the backend's own keys (ANTHROPIC_API_KEY /
 * GEMINI_API_KEY in its environment), and every other account uses the owner's key (the owner's Settings key, else
 * the backend's): one key for all accounts, billed to the owner. `owner` is the owner's repository; without it,
 * other accounts get no shared key.
 */
export async function readAssistantSettings(repo: UserRepository, env: NodeJS.ProcessEnv = process.env, box?: SecretBox, owner?: UserRepository): Promise<AssistantSettings> {
  const shared = repo.userId !== OWNER_ID && owner
    ? await Promise.all([readApiKey(owner, SETTING_KEYS.apiKey, box), readApiKey(owner, SETTING_KEYS.geminiApiKey, box)])
    : [null, null];
  const [provider, stored, model, gStored, gModel, notes] = await Promise.all([
    repo.getSetting(SETTING_KEYS.provider),
    readApiKey(repo, SETTING_KEYS.apiKey, box),
    repo.getSetting(SETTING_KEYS.model),
    readApiKey(repo, SETTING_KEYS.geminiApiKey, box),
    repo.getSetting(SETTING_KEYS.geminiModel),
    repo.getSetting(SETTING_KEYS.notes),
  ]);
  const key = (saved: string | null, fromEnv: string | undefined, ownerKey: string | null) => {
    if (saved) return { apiKey: saved, apiKeySource: 'settings' as KeySource };
    const e = fromEnv?.trim() || null;
    if (repo.userId === OWNER_ID) return { apiKey: e, apiKeySource: (e ? 'environment' : null) as KeySource };
    const s = owner ? ownerKey ?? e : null;
    return { apiKey: s, apiKeySource: (s ? 'shared' : null) as KeySource };
  };
  return {
    provider: provider === 'gemini' ? 'gemini' : 'anthropic',
    ...key(stored, env.ANTHROPIC_API_KEY, shared[0]),
    model: ASSISTANT_MODELS.some((m) => m.id === model) ? (model as AssistantModel) : DEFAULT_MODEL,
    gemini: { ...key(gStored, env.GEMINI_API_KEY, shared[1]), model: gModel },
    notes: notes ?? '',
  };
}

const updateSchema = z.object({
  provider: z.enum(PROVIDERS).optional(),
  // A string saves a new key, null removes the saved one, absent leaves it as it is.
  apiKey: z.string().trim().regex(/^sk-ant-[A-Za-z0-9_-]{20,}$/, 'That doesn’t look like an Anthropic API key (it starts with sk-ant-)').nullable().optional(),
  model: z.enum(ASSISTANT_MODELS.map((m) => m.id) as [AssistantModel, ...AssistantModel[]]).optional(),
  // Older keys look like AIza…; newer ones contain dots (e.g. AQ.…).
  geminiApiKey: z.string().trim().regex(/^[A-Za-z0-9._-]{30,120}$/, 'That doesn’t look like a Gemini API key (copy it from Google AI Studio → Get API key)').nullable().optional(),
  geminiModel: z.string().trim().regex(/^[a-z0-9][a-z0-9.\-]{1,79}$/, 'Pick a model from the list').optional(),
  notes: z.string().max(5000, 'Keep the notes under 5,000 characters').optional(),
});


/** A Gemini error as a short message for the Settings page and the chat. */
export function geminiProblem(err: GeminiError): { status: number; code: string; message: string } {
  if (err.status === 0) return { status: 502, code: 'unreachable', message: err.message };
  if (err.reason === 'API_KEY_INVALID' || err.status === 401 || err.status === 403) {
    return { status: 400, code: 'bad_api_key', message: 'Google didn’t accept the Gemini API key. Check it in Settings.' };
  }
  if (err.status === 429) {
    // Google says which quota ran out; a limit of 0 means this model has no free tier at all.
    const noFreeTier = /limit:\s*0\b/.test(err.message);
    return {
      status: 429, code: 'rate_limited',
      message: noFreeTier
        ? 'This Gemini model isn’t included in Google’s free tier. Pick a “Flash” model (e.g. gemini-flash-latest) in Settings.'
        : `Gemini’s limit for now is used up (the free tier has per-minute and daily limits). Try again later or pick another model in Settings. Google said: ${err.message.slice(0, 200)}`,
    };
  }
  if (err.status === 404) return { status: 400, code: 'bad_model', message: 'That Gemini model isn’t available to this key. Pick another in Settings.' };
  return { status: 502, code: 'assistant_error', message: `Gemini couldn’t answer: ${err.message}` };
}

/** Settings for the assistant. API keys are write-only: responses say only whether one is set and its last 4 characters. */
export function settingsRouter(env: NodeJS.ProcessEnv = process.env, fetchFn: typeof fetch = fetch, box?: SecretBox, owner?: UserRepository): Router {
  const r = Router();
  // A shared key is the owner's: other accounts see only that one is set, not any of it.
  const keyView = (k: string | null, source: KeySource) => ({ configured: k !== null, source, last4: k && source !== 'shared' ? k.slice(-4) : null });
  const view = async (repo: UserRepository) => {
    const s = await readAssistantSettings(repo, env, box, owner);
    return {
      provider: s.provider,
      apiKey: keyView(s.apiKey, s.apiKeySource),
      model: s.model,
      models: ASSISTANT_MODELS,
      gemini: { apiKey: keyView(s.gemini.apiKey, s.gemini.apiKeySource), model: s.gemini.model },
      notes: s.notes,
    };
  };

  r.get('/assistant', wrap(async (_req, res, repo) => res.json(await view(repo))));

  r.put('/assistant', wrap(async (req, res, repo) => {
    const parsed = updateSchema.safeParse(req.body);
    if (!parsed.success) {
      return res.status(400).json({ error: { code: 'invalid', message: parsed.error.issues[0]?.message ?? 'Invalid settings' } });
    }
    const { provider, apiKey, model, geminiApiKey, geminiModel, notes } = parsed.data;
    if (provider !== undefined) await repo.setSetting(SETTING_KEYS.provider, provider);
    if (apiKey === null) await repo.deleteSettings([SETTING_KEYS.apiKey]);
    else if (apiKey !== undefined) await saveApiKey(repo, SETTING_KEYS.apiKey, apiKey, box);
    if (model !== undefined) await repo.setSetting(SETTING_KEYS.model, model);
    if (geminiApiKey === null) await repo.deleteSettings([SETTING_KEYS.geminiApiKey]);
    else if (geminiApiKey !== undefined) await saveApiKey(repo, SETTING_KEYS.geminiApiKey, geminiApiKey, box);
    if (geminiModel !== undefined) await repo.setSetting(SETTING_KEYS.geminiModel, geminiModel);
    if (notes !== undefined) await repo.setSetting(SETTING_KEYS.notes, notes.trim());
    res.json(await view(repo));
  }));

  /** The Gemini models your key can use. Picks one for you the first time (a "flash" model). */
  r.get('/assistant/gemini-models', wrap(async (_req, res, repo) => {
    const s = await readAssistantSettings(repo, env, box, owner);
    if (!s.gemini.apiKey) return res.status(409).json({ error: { code: 'no_api_key', message: 'Add your Gemini API key first.' } });
    try {
      const models = await listGeminiModels(fetchFn, s.gemini.apiKey);
      let model = s.gemini.model;
      if (!model || !models.some((m) => m.id === model)) {
        model = defaultGeminiModel(models);
        if (model) await repo.setSetting(SETTING_KEYS.geminiModel, model);
      }
      res.json({ models, model });
    } catch (err) {
      if (!(err instanceof GeminiError)) throw err;
      const p = geminiProblem(err);
      res.status(p.status).json({ error: { code: p.code, message: p.message } });
    }
  }));

  return r;
}
