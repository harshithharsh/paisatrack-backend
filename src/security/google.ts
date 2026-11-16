import { createRemoteJWKSet, jwtVerify, type JWTVerifyGetKey } from 'jose';

/** Who Google says signed in, after the token has been checked. */
export interface GoogleIdentity {
  /** Google's stable account id. */
  sub: string;
  email: string;
  emailVerified: boolean;
  name: string | null;
}

/** Checks a Google ID token and returns who it belongs to; throws if anything about it is wrong. */
export type GoogleVerifier = (idToken: string) => Promise<GoogleIdentity>;

export class GoogleTokenError extends Error {}

const GOOGLE_ISSUERS = ['https://accounts.google.com', 'accounts.google.com'];
const GOOGLE_KEYS = 'https://www.googleapis.com/oauth2/v3/certs';

/**
 * Verifies ID tokens from Google Sign-In: signed by one of Google's published keys, issued by Google, meant for one of
 * PaisaTrack's own client IDs, and not expired. Nothing the phone sends is trusted without this check.
 * `keys` lets tests use their own key set instead of Google's.
 */
export function createGoogleVerifier(clientIds: string[], keys: JWTVerifyGetKey = createRemoteJWKSet(new URL(GOOGLE_KEYS))): GoogleVerifier {
  if (!clientIds.length) throw new Error('Google sign-in needs at least one client ID');
  return async (idToken) => {
    let payload;
    try {
      ({ payload } = await jwtVerify(idToken, keys, { issuer: GOOGLE_ISSUERS, audience: clientIds, clockTolerance: 30 }));
    } catch (err) {
      throw new GoogleTokenError(err instanceof Error ? err.message : 'Invalid Google token');
    }
    const email = typeof payload.email === 'string' ? payload.email.trim().toLowerCase() : '';
    if (!payload.sub || !email) throw new GoogleTokenError('The Google token has no account or email');
    return {
      sub: payload.sub,
      email,
      emailVerified: payload.email_verified === true || payload.email_verified === 'true',
      name: typeof payload.name === 'string' ? payload.name : null,
    };
  };
}
