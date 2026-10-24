import { randomBytes } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { redact } from '../src/logger.js';
import { PersistentOAuthProvider, OAUTH_KEYS } from '../src/mcp/oauthProvider.js';
import { MemoryRepository } from '../src/repositories/memoryRepository.js';
import { safeMessage } from '../src/routes/api.js';
import { SecretBox } from '../src/security/crypto.js';

const key = randomBytes(32).toString('base64');

describe('SecretBox', () => {
  it('round-trips and produces different ciphertexts', () => {
    const box = new SecretBox(key);
    const a = box.encrypt('secret');
    expect(a).not.toContain('secret');
    expect(box.decrypt(a)).toBe('secret');
    expect(box.encrypt('secret')).not.toBe(a);
  });
  it('rejects tampering and bad keys', () => {
    const box = new SecretBox(key);
    const sealed = box.encrypt('x').split(':');
    const tag = Buffer.from(sealed[2], 'base64');
    tag[0] ^= 0xff; // flip bits in the auth tag so the check must fail
    sealed[2] = tag.toString('base64');
    expect(() => box.decrypt(sealed.join(':'))).toThrow();
    expect(() => new SecretBox('short')).toThrow(/32 bytes/);
  });
});

describe('PersistentOAuthProvider', () => {
  it('stores tokens encrypted and discards registrations for another callback', async () => {
    const repo = new MemoryRepository();
    const box = new SecretBox(key);
    const p = new PersistentOAuthProvider(repo, box, 'http://localhost:4000/cb', 'portfolio:read');
    await p.saveTokens({ access_token: 'at-123', token_type: 'Bearer' });
    expect(repo.secrets.get(OAUTH_KEYS.tokens)).not.toContain('at-123');
    expect((await p.tokens())?.access_token).toBe('at-123');

    await p.saveClientInformation({ client_id: 'c1' });
    expect(await p.clientInformation()).toEqual({ client_id: 'c1' });
    const other = new PersistentOAuthProvider(repo, box, 'http://localhost:9999/cb', 'portfolio:read');
    expect(await other.clientInformation()).toBeUndefined();

    await p.invalidateCredentials('all');
    expect(await p.tokens()).toBeUndefined();
  });
});

describe('redaction', () => {
  it('redacts sensitive keys in log metadata', () => {
    expect(redact({ access_token: 'a', nested: { Authorization: 'b', ok: 1 } })).toEqual({
      access_token: '[REDACTED]', nested: { Authorization: '[REDACTED]', ok: 1 },
    });
  });
  it('strips bearer tokens from error messages', () => {
    expect(safeMessage(new Error('failed with Bearer abc.def-123'))).toBe('failed with Bearer [REDACTED]');
  });
});
