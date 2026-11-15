import Anthropic from '@anthropic-ai/sdk';
import type { UserRepository } from '../repositories/types.js';
import type { AssistantModel } from '../routes/settings.js';
import type { CreateMessage } from './assistant.js';
import { geminiText } from './gemini.js';

export { briefFacts } from './overview.js';

/** The dashboard's AI brief: one headline, what is going well, and what needs a look. */
export interface Brief {
  headline: string;
  progress: string[];
  attention: string[];
  generatedAt: string;
  provider: 'anthropic' | 'gemini';
  model: string;
}

export const BRIEF_KEY = 'assistant:brief';

export async function storedBrief(repo: UserRepository): Promise<Brief | null> {
  try {
    const raw = await repo.getSetting(BRIEF_KEY);
    return raw ? (JSON.parse(raw) as Brief) : null;
  } catch {
    return null;
  }
}

const SYSTEM = `You are Rupa, the assistant inside PaisaTrack. You write the short brief at the top of a personal finance dashboard (PaisaTrack, India, amounts in INR).
You get the user's own figures as JSON. Tell them plainly how things are progressing and what needs their attention.

Rules:
- Use only the figures given. Never invent numbers, prices, dates or news.
- Write amounts the Indian way and short: ₹8.28Cr, ₹16.85L, ₹4,047.
- Plain, simple English. Each point is one short sentence, at most 22 words, with the number that backs it.
- "progress": 2 to 4 points on how the portfolio and goals are doing.
- "attention": 0 to 4 points on things to look at, most important first: goals behind schedule, overdue or closing loans,
  card dues, spending over budget, one asset class dominating, holdings with a large loss, missing data. Empty if nothing stands out.
- Financial assets exclude property and vehicles; prefer the financial return when judging investment performance.
- Observations only. Do not tell the user to buy, sell or switch any investment or product.
- Reply with only this JSON, no code fence: {"headline": string (max 16 words), "progress": string[], "attention": string[]}`;

/** Reads the model's reply: the JSON object, even if it came wrapped in a code fence or a sentence. */
export function parseBrief(text: string): Pick<Brief, 'headline' | 'progress' | 'attention'> | null {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try {
    const j = JSON.parse(text.slice(start, end + 1)) as Record<string, unknown>;
    const list = (v: unknown) => (Array.isArray(v) ? v.filter((x): x is string => typeof x === 'string' && !!x.trim()).map((x) => x.trim().slice(0, 300)).slice(0, 5) : []);
    const headline = typeof j.headline === 'string' ? j.headline.trim().slice(0, 200) : '';
    const progress = list(j.progress);
    const attention = list(j.attention);
    return headline || progress.length || attention.length ? { headline, progress, attention } : null;
  } catch {
    return null;
  }
}

export class BriefError extends Error {}

/** Asks the chosen provider for the brief. One request, no tools; provider errors pass through to the route. */
export async function writeBrief(facts: unknown, notes: string, by:
  | { provider: 'anthropic'; create: CreateMessage; model: AssistantModel }
  | { provider: 'gemini'; fetchFn: typeof fetch; apiKey: string; model: string }): Promise<Pick<Brief, 'headline' | 'progress' | 'attention'>> {
  const user = `${notes.trim() ? `The user's notes about people and payees:\n${notes.trim()}\n\n` : ''}Figures:\n${JSON.stringify(facts)}`;
  let text: string;
  if (by.provider === 'gemini') {
    text = await geminiText(by.fetchFn, by.apiKey, by.model, SYSTEM, user);
  } else {
    const fallback = by.model === 'claude-haiku-5-5' ? {} : { betas: ['server-side-fallback-2026-07-01'], fallbacks: 'default' as const };
    const response = await by.create({
      model: by.model, max_tokens: 4000, output_config: { effort: 'low' }, system: SYSTEM, messages: [{ role: 'user', content: user }], ...fallback,
    });
    if (response.stop_reason === 'refusal') throw new BriefError('Rupa declined to write the brief. Try again.');
    text = response.content.filter((b): b is Anthropic.Beta.BetaTextBlock => b.type === 'text').map((b) => b.text).join('\n');
  }
  const brief = parseBrief(text);
  if (!brief) throw new BriefError('Rupa’s reply couldn’t be read. Try again.');
  return brief;
}
