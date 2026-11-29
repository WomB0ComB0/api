import { generateSecureToken, hashData, type Sha256Hex } from '@resq-systems/security/crypto';
import { toPositiveInt } from '@resq-systems/types';

export type UserRole = 'user' | 'admin';

/**
 * The only Hasura role a token ever carries. Hasura's built-in `admin` role skips every permission
 * and the allow-list, so admin accounts get `user` too: the links metadata scopes that role to the
 * caller's own rows and checks core.users.role where an admin may do more (publishing links).
 * Operators who need unrestricted access use the admin secret on the private network.
 */
export type HasuraRole = 'user';

/** The one algorithm core signs access tokens with, and the only one it accepts when verifying them. */
export const ACCESS_TOKEN_ALGORITHM = 'HS256';

/**
 * `iss` signed into every access token core issues.
 *
 * Core does not require `iss` or `aud` yet: tokens issued before these claims were added carry
 * neither, and media and Hasura don't check them. Once every live token carries both, all three
 * services can require them together.
 */
export const ACCESS_TOKEN_ISSUER = 'https://api.mikeodnis.dev';

/** `aud` signed into every access token: the services that accept core's access tokens. */
export const ACCESS_TOKEN_AUDIENCE: readonly string[] = Object.freeze([
  'https://api.mikeodnis.dev/v1/core',
  'https://api.mikeodnis.dev/v1/media',
  'https://api.mikeodnis.dev/v1/links',
]);

export type AccessTokenPayload = {
  sub: string;
  email: string;
  role: UserRole;
  'https://hasura.io/jwt/claims': {
    'x-hasura-default-role': HasuraRole;
    'x-hasura-allowed-roles': HasuraRole[];
    'x-hasura-user-id': string;
  };
};

export function buildAccessTokenPayload(user: {
  id: string;
  email: string;
  role: UserRole;
}): AccessTokenPayload {
  return {
    sub: user.id,
    email: user.email,
    role: user.role,
    'https://hasura.io/jwt/claims': {
      'x-hasura-default-role': 'user',
      'x-hasura-allowed-roles': ['user'],
      'x-hasura-user-id': user.id,
    },
  };
}

export function sha256Hex(value: string): Sha256Hex {
  return hashData(value);
}

const REFRESH_TOKEN_BYTES = toPositiveInt(48);
const API_KEY_BYTES = toPositiveInt(32);

export function generateRefreshToken(): { raw: string; hash: Sha256Hex } {
  const raw = generateSecureToken(REFRESH_TOKEN_BYTES);
  return { raw, hash: sha256Hex(raw) };
}

export function generateApiKey(): { raw: string; prefix: string; hash: Sha256Hex } {
  const secret = generateSecureToken(API_KEY_BYTES);
  const raw = `mk_live_${secret}`;
  const prefix = raw.slice(0, 14);
  return { raw, prefix, hash: sha256Hex(raw) };
}
