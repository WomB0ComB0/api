import { bearer } from '@elysiajs/bearer';
import { jwt } from '@elysiajs/jwt';
import { Elysia, status } from 'elysia';
import type { AppConfig } from '../config.js';
import type { Database } from '../db.js';
import {
  ACCESS_TOKEN_ALGORITHM,
  ACCESS_TOKEN_AUDIENCE,
  ACCESS_TOKEN_ISSUER,
  sha256Hex,
  type AccessTokenPayload,
  type UserRole,
} from '../auth/tokens.js';

export interface AuthUser {
  id: string;
  email: string;
  role: UserRole;
  authType: 'jwt' | 'api_key';
  scopes?: string[];
}

interface ApiKeyLookupRow extends Record<string, unknown> {
  key_id: string;
  user_id: string;
  email: string;
  role: UserRole;
  is_active: boolean;
  scopes: string[];
  expires_at: string | Date | null;
  revoked_at: string | Date | null;
}

interface AccessTokenVerifyOptions {
  algorithms: string[];
}

interface AuthContext {
  headers: Record<string, string | undefined>;
  bearer: string | undefined;
  jwt: { verify(token?: string, options?: AccessTokenVerifyOptions): Promise<unknown> };
}

/**
 * Passed to jose's jwtVerify through @elysiajs/jwt. Without `algorithms`, jose accepts any HMAC
 * algorithm (HS256, HS384 or HS512) for a raw secret, whatever `alg` core signs with.
 * `issuer` and `audience` are left out on purpose: see ACCESS_TOKEN_ISSUER.
 */
const ACCESS_TOKEN_VERIFY_OPTIONS: AccessTokenVerifyOptions = Object.freeze({
  algorithms: [ACCESS_TOKEN_ALGORITHM],
});

/** OpenAPI security for routes that take a Bearer JWT or an `mk_live_*` API key. */
const JWT_OR_API_KEY_SECURITY = [{ bearerAuth: [] }, { apiKeyAuth: [] }];
/** OpenAPI security for routes that refuse API keys. */
const JWT_ONLY_SECURITY = [{ bearerAuth: [] }];

/** An API key from `X-API-Key`, or from `Authorization: Bearer mk_live_...`; undefined when neither has one. */
function extractApiKey(apiKeyHeader: string | undefined, bearerToken: string | undefined): string | undefined {
  if (typeof apiKeyHeader === 'string' && apiKeyHeader.trim() !== '') {
    return apiKeyHeader.trim();
  }
  if (typeof bearerToken === 'string' && bearerToken.startsWith('mk_live_')) {
    return bearerToken.trim();
  }
  return undefined;
}

export function createJwtPlugin(config: AppConfig) {
  return jwt({
    name: 'jwt',
    secret: config.jwtSecret,
    alg: ACCESS_TOKEN_ALGORITHM,
    exp: config.jwtAccessTtl,
    iss: ACCESS_TOKEN_ISSUER,
    aud: [...ACCESS_TOKEN_AUDIENCE],
  });
}

/**
 * Named, deduplicated Elysia auth macro plugin using @elysiajs/bearer and @elysiajs/jwt.
 *
 * Usage on any route:
 *   - `{ auth: true }`    -> resolves non-null `authUser` (JWT or API key) or returns 401
 *   - `{ jwtAuth: true }` -> same, but returns 403 to a valid API key; the spec lists bearerAuth only
 *   - `{ admin: true }`   -> implies `jwtAuth: true` and enforces `authUser.role === 'admin'` or returns 403
 *
 * Each macro sets its own OpenAPI `security`. Elysia appends a macro's detail arrays to those of the
 * macros it composes, so `jwtAuth` must not compose `auth`, or its operations would list apiKeyAuth.
 */
export function createAuthMacro(db: Database, config: AppConfig) {
  async function authenticateApiKey(rawApiKey: string, acceptApiKeys: boolean) {
    const keyHash = sha256Hex(rawApiKey);
    // Single atomic query: verify key + active user + expiry AND touch last_used_at
    const result = await db.query<ApiKeyLookupRow>(
      `UPDATE core.api_keys k
       SET last_used_at = NOW()
       FROM core.users u
       WHERE k.user_id = u.id
         AND k.key_hash = $1
         AND k.revoked_at IS NULL
         AND (k.expires_at IS NULL OR k.expires_at > NOW())
         AND u.is_active = true
       RETURNING k.id AS key_id, k.user_id, u.email, u.role, u.is_active, k.scopes, k.expires_at, k.revoked_at`,
      [keyHash]
    );

    const row = result.rows[0];
    if (!row) {
      return status(401, { error: 'Invalid, expired, or revoked API key' });
    }
    if (!acceptApiKeys) {
      return status(403, { error: 'API keys are not accepted here; authenticate with a Bearer JWT' });
    }

    const authUser: AuthUser = {
      id: row.user_id,
      email: row.email,
      role: row.role,
      authType: 'api_key',
      scopes: row.scopes,
    };
    return { authUser };
  }

  async function authenticate(
    { headers, bearer: bearerToken, jwt: jwtHelper }: AuthContext,
    { acceptApiKeys }: { acceptApiKeys: boolean }
  ) {
    const rawApiKey = extractApiKey(headers['x-api-key'], bearerToken);
    if (rawApiKey) {
      return authenticateApiKey(rawApiKey, acceptApiKeys);
    }

    if (!bearerToken) {
      return status(401, { error: 'Unauthorized' });
    }

    const payload = (await jwtHelper.verify(bearerToken, ACCESS_TOKEN_VERIFY_OPTIONS)) as
      | (Partial<AccessTokenPayload> & { exp?: unknown })
      | false;
    if (
      !payload ||
      typeof payload.sub !== 'string' ||
      typeof payload.email !== 'string' ||
      typeof payload.exp !== 'number' ||
      (payload.role !== 'user' && payload.role !== 'admin')
    ) {
      return status(401, { error: 'Invalid or expired token' });
    }

    const authUser: AuthUser = {
      id: payload.sub,
      email: payload.email,
      role: payload.role,
      authType: 'jwt',
    };
    return { authUser };
  }

  return new Elysia({ name: 'core.auth.macro' })
    .use(bearer())
    .use(createJwtPlugin(config))
    .macro('auth', {
      resolve: (context) => authenticate(context, { acceptApiKeys: true }),
      detail: {
        security: JWT_OR_API_KEY_SECURITY,
      },
    })
    .macro('jwtAuth', {
      resolve: (context) => authenticate(context, { acceptApiKeys: false }),
      detail: {
        security: JWT_ONLY_SECURITY,
      },
    })
    .macro('admin', {
      jwtAuth: true,
      beforeHandle({ authUser }) {
        if (authUser.authType !== 'jwt' || authUser.role !== 'admin') {
          return status(403, { error: 'Forbidden' });
        }
        return undefined;
      },
    })
    .as('scoped');
}
