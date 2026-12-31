import { randomBytes } from 'node:crypto';
import type { OAuthClientProvider } from '@modelcontextprotocol/sdk/client/auth.js';
import type {
  OAuthClientInformationMixed,
  OAuthClientMetadata,
  OAuthTokens,
} from '@modelcontextprotocol/sdk/shared/auth.js';
import type { SecretStore } from '../repositories/types.js';
import type { SecretBox } from '../security/crypto.js';
import { logger } from '../logger.js';

export const OAUTH_KEYS = {
  client: 'indmoney.client',
  tokens: 'indmoney.tokens',
  verifier: 'indmoney.code_verifier',
  state: 'indmoney.state',
  discovery: 'indmoney.discovery',
} as const;

/**
 * Server-side OAuth 2.1 (PKCE + dynamic client registration) state for the INDmoney MCP server.
 * Everything is encrypted with SecretBox before it reaches Postgres, and nothing here is ever
 * returned to the frontend. The browser only sees the authorization URL.
 */
export class PersistentOAuthProvider implements OAuthClientProvider {
  /** Set when the SDK asks us to send the user to INDmoney's sign-in page. */
  pendingAuthorizationUrl: URL | null = null;

  constructor(
    private readonly repo: SecretStore,
    private readonly box: SecretBox,
    private readonly callbackUrl: string,
    private readonly scope: string,
  ) {}

  get redirectUrl() {
    return this.callbackUrl;
  }

  get clientMetadata(): OAuthClientMetadata {
    return {
      client_name: 'Personal Finance Dashboard (local, read-only)',
      redirect_uris: [this.callbackUrl],
      grant_types: ['authorization_code', 'refresh_token'],
      response_types: ['code'],
      token_endpoint_auth_method: 'client_secret_post',
      scope: this.scope,
    };
  }

  /**
   * Reads one stored value. A value that can't be decrypted (sealed with a different TOKEN_ENCRYPTION_KEY, as after
   * copying a database to another server) or isn't valid JSON is deleted and treated as missing, so the person is
   * asked to sign in to INDmoney again instead of getting an error.
   */
  private async read<T>(key: string): Promise<T | undefined> {
    const sealed = await this.repo.getSecret(key);
    if (!sealed) return undefined;
    try {
      return JSON.parse(this.box.decrypt(sealed)) as T;
    } catch {
      logger.warn('Stored INDmoney sign-in data could not be read; it was removed and a new sign-in is needed', { key });
      await this.repo.deleteSecrets([key]);
      return undefined;
    }
  }

  private async write(key: string, value: unknown) {
    await this.repo.setSecret(key, this.box.encrypt(JSON.stringify(value)));
  }

  async state() {
    const state = randomBytes(24).toString('base64url');
    await this.write(OAUTH_KEYS.state, state);
    return state;
  }

  async expectedState() {
    return this.read<string>(OAUTH_KEYS.state);
  }

  async clientInformation() {
    const stored = await this.read<{ redirect: string; info: OAuthClientInformationMixed }>(OAUTH_KEYS.client);
    // A registration made for a different callback URL cannot be reused.
    return stored && stored.redirect === this.callbackUrl ? stored.info : undefined;
  }

  async saveClientInformation(info: OAuthClientInformationMixed) {
    await this.write(OAUTH_KEYS.client, { redirect: this.callbackUrl, info });
  }

  async tokens() {
    return this.read<OAuthTokens>(OAUTH_KEYS.tokens);
  }

  async saveTokens(tokens: OAuthTokens) {
    await this.write(OAUTH_KEYS.tokens, tokens);
  }

  async redirectToAuthorization(url: URL) {
    this.pendingAuthorizationUrl = url;
  }

  async saveCodeVerifier(verifier: string) {
    await this.write(OAUTH_KEYS.verifier, verifier);
  }

  async codeVerifier() {
    const v = await this.read<string>(OAUTH_KEYS.verifier);
    if (!v) throw new Error('No PKCE code verifier stored; start the INDmoney sign-in again.');
    return v;
  }

  async invalidateCredentials(scope: 'all' | 'client' | 'tokens' | 'verifier' | 'discovery') {
    const map = {
      all: Object.values(OAUTH_KEYS),
      client: [OAUTH_KEYS.client],
      tokens: [OAUTH_KEYS.tokens],
      verifier: [OAUTH_KEYS.verifier],
      discovery: [OAUTH_KEYS.discovery],
    };
    await this.repo.deleteSecrets([...map[scope]]);
  }
}
