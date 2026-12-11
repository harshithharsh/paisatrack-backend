import type { UserRepository } from '../repositories/types.js';
import type { BudgetRouter } from '../routes/budget.js';
import type { GoalWriter } from '../routes/goals.js';
import type { PriceService } from './prices.js';
import { callTool, contextNote, MAX_ROUNDS, SYSTEM, TOO_MANY_STEPS, TOOLS, toolbox, type AssistantChange } from './assistant.js';

/** Google's Gemini API (generateContent). Called with plain fetch; the key goes in the x-goog-api-key header. */
const BASE = 'https://generativelanguage.googleapis.com/v1beta';

/** One turn of a Gemini conversation, kept exactly as the API returned it (parts may carry thought signatures). */
export interface GeminiContent {
  role: 'user' | 'model';
  parts: Record<string, unknown>[];
}

export class GeminiError extends Error {
  constructor(message: string, readonly status: number, readonly reason: string | null) {
    super(message);
  }
}

type Fetch = typeof fetch;

async function call<T>(fetchFn: Fetch, apiKey: string, path: string, body?: unknown): Promise<T> {
  let res: Response;
  try {
    res = await fetchFn(`${BASE}${path}`, {
      method: body === undefined ? 'GET' : 'POST',
      headers: { 'x-goog-api-key': apiKey, 'Content-Type': 'application/json' },
      body: body === undefined ? undefined : JSON.stringify(body),
      // Without a limit a stalled connection leaves the app waiting forever.
      signal: AbortSignal.timeout(90_000),
    });
  } catch (err) {
    if ((err as Error)?.name === 'TimeoutError') throw new GeminiError('Gemini took too long to answer. Try again in a minute.', 0, 'TIMEOUT');
    throw new GeminiError('Couldn’t reach Google’s Gemini API. Check your internet connection.', 0, null);
  }
  const json = (await res.json().catch(() => null)) as { error?: { message?: string; status?: string; details?: { reason?: string }[] } } | null;
  if (!res.ok) {
    const reason = json?.error?.details?.find((d) => d.reason)?.reason ?? json?.error?.status ?? null;
    throw new GeminiError(json?.error?.message ?? `Gemini request failed (${res.status})`, res.status, reason);
  }
  return json as T;
}

/** Models this key can use for chat, newest names first. */
export async function listGeminiModels(fetchFn: Fetch, apiKey: string): Promise<{ id: string; label: string }[]> {
  const out: { id: string; label: string }[] = [];
  let pageToken: string | undefined;
  for (let page = 0; page < 5; page++) {
    const r = await call<{ models?: { name: string; displayName?: string; supportedGenerationMethods?: string[] }[]; nextPageToken?: string }>(
      fetchFn, apiKey, `/models?pageSize=200${pageToken ? `&pageToken=${encodeURIComponent(pageToken)}` : ''}`,
    );
    for (const m of r.models ?? []) {
      const id = m.name.replace(/^models\//, '');
      // Chat models only: skip embedding, image, speech and live-audio variants.
      if (!m.supportedGenerationMethods?.includes('generateContent')
        || /embed|image|tts|audio|live|aqa|veo|imagen|lyria|banana|robotics|transcribe|research|antigravity|computer-use|customtools/i.test(id)) continue;
      out.push({ id, label: m.displayName ?? id });
    }
    if (!r.nextPageToken) break;
    pageToken = r.nextPageToken;
  }
  return out.sort((a, b) => b.id.localeCompare(a.id, undefined, { numeric: true }));
}

/**
 * A sensible default: Google's "gemini-flash-latest" alias (the current Flash model, on the free tier), else the
 * newest plain "gemini-N-flash", else any flash model, else the first listed.
 */
export function defaultGeminiModel(models: { id: string }[]): string | null {
  return models.find((m) => m.id === 'gemini-flash-latest')?.id
    ?? models.find((m) => /^gemini-[\d.]+-flash$/.test(m.id))?.id
    ?? models.find((m) => /flash/.test(m.id) && !/lite|preview|exp/.test(m.id))?.id
    ?? models.find((m) => /flash/.test(m.id))?.id
    ?? models[0]?.id
    ?? null;
}

/** Gemini's Schema is an OpenAPI subset: ["integer","null"] becomes type + nullable, and additionalProperties is dropped. */
function toGeminiSchema(s: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(s)) {
    if (k === 'additionalProperties') continue;
    if (k === 'type') {
      const types = (Array.isArray(v) ? v : [v]) as string[];
      const real = types.filter((t) => t !== 'null');
      out.type = (real[0] ?? 'string').toUpperCase();
      if (real.length < types.length) out.nullable = true;
    } else if (k === 'properties') {
      out.properties = Object.fromEntries(Object.entries(v as Record<string, Record<string, unknown>>).map(([p, ps]) => [p, toGeminiSchema(ps)]));
    } else if (k === 'items') {
      out.items = toGeminiSchema(v as Record<string, unknown>);
    } else {
      out[k] = v;
    }
  }
  return out;
}

// A tool that takes nothing is declared without parameters: Gemini rejects an object schema with no properties.
const DECLARATIONS = TOOLS.map((t) => ({
  name: t.name,
  description: t.description,
  ...(Object.keys((t.input_schema as { properties?: object }).properties ?? {}).length
    ? { parameters: toGeminiSchema(t.input_schema as unknown as Record<string, unknown>) }
    : {}),
}));

type Candidate = { content?: GeminiContent; finishReason?: string };
type GenerateResponse = { candidates?: Candidate[]; promptFeedback?: { blockReason?: string } };

/** One user turn with Gemini: same tools, same rules and same Undo records as the Claude assistant. */
export async function runGemini({ fetchFn = fetch, apiKey, model, notes, repo, budget, history, today = new Date(), overview, goals, prices, holdings, dataChanged }: {
  overview?: () => Promise<unknown>;
  holdings?: (assetType?: string) => Promise<unknown>;
  dataChanged?: () => void;
  goals?: GoalWriter;
  prices?: PriceService;
  fetchFn?: Fetch;
  apiKey: string;
  model: string;
  notes: string;
  repo: UserRepository;
  budget: BudgetRouter;
  history: GeminiContent[];
  today?: Date;
}): Promise<{ messages: GeminiContent[]; reply: string; changes: AssistantChange[] }> {
  const contents = [...history];
  const changes: AssistantChange[] = [];
  const run = toolbox(repo, budget, changes, overview, goals, prices, holdings, dataChanged);
  const systemInstruction = { parts: [{ text: `${SYSTEM}\n\n${contextNote(today, notes)}` }] };

  for (let round = 0; round < MAX_ROUNDS; round++) {
    const r = await call<GenerateResponse>(fetchFn, apiKey, `/models/${encodeURIComponent(model)}:generateContent`, {
      systemInstruction,
      contents,
      tools: [{ functionDeclarations: DECLARATIONS }],
    });
    const candidate = r.candidates?.[0];
    if (!candidate?.content?.parts?.length) {
      const why = r.promptFeedback?.blockReason ?? candidate?.finishReason;
      return { messages: contents, changes, reply: why ? `Gemini didn’t answer that (${why}). Try rephrasing it.` : 'Gemini sent back an empty reply. Try again.' };
    }
    // Keep the model's turn exactly as returned: parts can carry thought signatures it needs back.
    const content: GeminiContent = { role: 'model', parts: candidate.content.parts };
    contents.push(content);

    const calls = content.parts
      .map((p) => p.functionCall as { name: string; args?: unknown; id?: string } | undefined)
      .filter((c): c is { name: string; args?: unknown; id?: string } => !!c?.name);
    if (calls.length === 0) {
      const text = content.parts.filter((p) => typeof p.text === 'string' && !p.thought).map((p) => p.text as string).join('').trim();
      const cut = candidate.finishReason === 'MAX_TOKENS' ? '\n\n(My reply was cut short — ask me to continue.)' : '';
      return { messages: contents, changes, reply: (text || 'Done.') + cut };
    }

    const parts: Record<string, unknown>[] = [];
    for (const c of calls) {
      const { result, isError } = await callTool(run, c.name, c.args ?? {});
      parts.push({ functionResponse: { name: c.name, ...(c.id ? { id: c.id } : {}), response: isError ? { error: result } : { result } } });
    }
    // All the answers to one model turn go back together.
    contents.push({ role: 'user', parts });
  }
  return { messages: contents, changes, reply: TOO_MANY_STEPS };
}

/** One plain question to Gemini, no tools: returns the reply text (asked for as JSON). */
export async function geminiText(fetchFn: Fetch, apiKey: string, model: string, system: string, user: string): Promise<string> {
  const r = await call<GenerateResponse>(fetchFn, apiKey, `/models/${encodeURIComponent(model)}:generateContent`, {
    systemInstruction: { parts: [{ text: system }] },
    contents: [{ role: 'user', parts: [{ text: user }] }],
    generationConfig: { responseMimeType: 'application/json' },
  });
  const parts = r.candidates?.[0]?.content?.parts ?? [];
  return parts.filter((p) => typeof p.text === 'string' && !p.thought).map((p) => p.text as string).join('');
}
