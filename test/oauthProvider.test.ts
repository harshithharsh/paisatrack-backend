import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { OAUTH_KEYS, PersistentOAuthProvider } from '../src/mcp/oauthProvider.js';
import type { SecretStore } from '../src/repositories/types.js';
import { SecretBox } from '../src/security/crypto.js';

class MemorySecrets implements SecretStore {
  values = new Map<string, string>();
  async getSecret(key: string) { return this.values.get(key) ?? null; }
  async setSecret(key: string, value: string) { this.values.set(key, value); }
  async deleteSecrets(keys: string[]) { for (const k of keys) this.values.delete(k); }
}

const newKey = () => randomBytes(32).toString('base64');
const CALLBACK = 'https://api.example.com/api/connections/indmoney/callback';

describe('INDmoney sign-in storage', () => {
  it('reads back what it saved with the same encryption key', async () => {
    const store = new MemorySecrets();
    const provider = new PersistentOAuthProvider(store, store, new SecretBox(newKey()), CALLBACK, 'portfolio:read');
    await provider.saveTokens({ access_token: 'abc', token_type: 'Bearer' });
    expect(await provider.tokens()).toEqual({ access_token: 'abc', token_type: 'Bearer' });
  });

  it('treats data sealed with a different TOKEN_ENCRYPTION_KEY as signed out, and removes it', async () => {
    const store = new MemorySecrets();
    const local = new PersistentOAuthProvider(store, store, new SecretBox(newKey()), 'http://localhost:4001/api/connections/indmoney/callback', 'portfolio:read');
    await local.saveTokens({ access_token: 'abc', token_type: 'Bearer' });
    await local.saveClientInformation({ client_id: 'client-1' });

    // The same database on another server, with its own key.
    const server = new PersistentOAuthProvider(store, store, new SecretBox(newKey()), CALLBACK, 'portfolio:read');
    expect(await server.tokens()).toBeUndefined();
    expect(await server.clientInformation()).toBeUndefined();
    expect(store.values.has(OAUTH_KEYS.tokens)).toBe(false);
    expect(store.values.has(OAUTH_KEYS.client)).toBe(false);

    // A fresh sign-in then saves and reads normally.
    await server.saveTokens({ access_token: 'new', token_type: 'Bearer' });
    expect((await server.tokens())?.access_token).toBe('new');
  });

  it('treats a damaged value as signed out', async () => {
    const store = new MemorySecrets();
    store.values.set(OAUTH_KEYS.tokens, 'not-a-sealed-value');
    const provider = new PersistentOAuthProvider(store, store, new SecretBox(newKey()), CALLBACK, 'portfolio:read');
    expect(await provider.tokens()).toBeUndefined();
    expect(store.values.has(OAUTH_KEYS.tokens)).toBe(false);
  });
});
