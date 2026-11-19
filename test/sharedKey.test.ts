import { describe, expect, it } from 'vitest';
import { MemoryRepository } from '../src/repositories/memoryRepository.js';
import { OWNER_ID } from '../src/repositories/types.js';
import { readAssistantSettings } from '../src/routes/settings.js';

const OWNER_KEY = 'sk-ant-api03-owner-key-aaaaaaaaaaaaaaaaaaaa';
const OWN_KEY = 'sk-ant-api03-friend-own-key-bbbbbbbbbbbbbbbb';

describe('one Rupa key for every account', () => {
  it("lets another account use the owner's Settings key, but keeps notes per account", async () => {
    const root = new MemoryRepository();
    const owner = root.forUser(OWNER_ID);
    const friend = root.forUser(2);
    await owner.setSetting('assistant:anthropic_api_key', OWNER_KEY);
    await owner.setSetting('assistant:notes', 'owner-only notes');

    const s = await readAssistantSettings(friend, {}, undefined, owner);
    expect(s.apiKey).toBe(OWNER_KEY);
    expect(s.apiKeySource).toBe('shared');
    expect(s.notes).toBe('');
  });

  it("falls back to the backend's key for other accounts too", async () => {
    const root = new MemoryRepository();
    const s = await readAssistantSettings(root.forUser(2), { ANTHROPIC_API_KEY: OWNER_KEY }, undefined, root.forUser(OWNER_ID));
    expect(s).toMatchObject({ apiKey: OWNER_KEY, apiKeySource: 'shared' });
  });

  it("prefers the account's own key", async () => {
    const root = new MemoryRepository();
    await root.forUser(OWNER_ID).setSetting('assistant:anthropic_api_key', OWNER_KEY);
    await root.forUser(2).setSetting('assistant:anthropic_api_key', OWN_KEY);
    const s = await readAssistantSettings(root.forUser(2), {}, undefined, root.forUser(OWNER_ID));
    expect(s).toMatchObject({ apiKey: OWN_KEY, apiKeySource: 'settings' });
  });

  it('shares nothing when the owner is not given', async () => {
    const root = new MemoryRepository();
    await root.forUser(OWNER_ID).setSetting('assistant:anthropic_api_key', OWNER_KEY);
    const s = await readAssistantSettings(root.forUser(2), { ANTHROPIC_API_KEY: OWNER_KEY });
    expect(s.apiKey).toBeNull();
  });
});
