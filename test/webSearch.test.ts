import { describe, expect, it } from 'vitest';
import { SYSTEM, webSearch } from '../src/services/assistant.js';

describe('Rupa web search', () => {
  it('uses the dynamic-filtering search on Opus and Sonnet, and the basic one on Haiku', () => {
    expect(webSearch('claude-opus-5-5').type).toBe('web_search_20260209');
    expect(webSearch('claude-sonnet-5-5').type).toBe('web_search_20260209');
    expect(webSearch('claude-haiku-5-5').type).toBe('web_search_20250305');
  });

  it('caps searches per message and searches from India', () => {
    const tool = webSearch('claude-opus-5-5') as { max_uses: number; user_location: { country: string } };
    expect(tool.max_uses).toBe(5);
    expect(tool.user_location.country).toBe('IN');
  });

  it('asks for insight instead of a referral, and keeps personal data out of searches', () => {
    expect(SYSTEM).toMatch(/Never answer with "consult a financial adviser"/);
    expect(SYSTEM).toMatch(/never put the user's name, amounts, accounts or holdings list into a search/);
  });
});
