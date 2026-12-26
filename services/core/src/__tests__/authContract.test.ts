import { describe, expect, test } from 'bun:test';
import { treaty } from '@elysiajs/eden';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { buildApp } from '../app.js';
import { ACCESS_TOKEN_ALGORITHM, ACCESS_TOKEN_AUDIENCE, ACCESS_TOKEN_ISSUER } from '../auth/tokens.js';
import { loadConfig } from '../config.js';
import { createInMemoryDb } from './support/inMemoryDb.js';
import {
  _getDummyPasswordHashForTest,
  _resetDummyPasswordHashForTest,
} from '../modules/auth/service.js';

// Generated per run so no signing secret is ever committed.
const testConfig = loadConfig({
  NODE_ENV: 'test',
  JWT_SECRET: randomBytes(32).toString('base64url'),
});

const PASSWORD = `Pw-${randomUUID()}`;

const HMAC_DIGEST = { HS256: 'sha256', HS384: 'sha384', HS512: 'sha512' } as const;

function encodeSegment(value: unknown): string {
  return Buffer.from(JSON.stringify(value)).toString('base64url');
}

interface JwtSegment {
  alg?: unknown;
  iss?: unknown;
  aud?: unknown;
}

function decodeSegment(segment: string | undefined): JwtSegment {
  return JSON.parse(Buffer.from(segment ?? '', 'base64url').toString('utf8'));
}

function required<T>(value: T | null | undefined, what: string): T {
  if (value === null || value === undefined) throw new Error(`missing ${what}`);
  return value;
}

type HttpMethod = 'get' | 'head' | 'post' | 'put' | 'patch' | 'delete';

interface OpenApiOperation {
  security?: unknown;
  requestBody?: {
    content: {
      'application/json'?: {
        schema: { properties?: { scopes?: { description?: string; items?: { enum?: string[] } } } };
      };
    };
  };
}

interface OpenApiSpec {
  paths: Record<string, Partial<Record<HttpMethod, OpenApiOperation>>>;
  components: { securitySchemes: { apiKeyAuth?: { description?: string } } };
}

async function fetchSpec(app: ReturnType<typeof buildApp>): Promise<OpenApiSpec> {
  const res = await app.handle(new Request('http://localhost/v1/core/openapi.json'));
  expect(res.status).toBe(200);
  return (await res.json()) as OpenApiSpec;
}

/** Signs a JWT by hand, with the given HMAC algorithm and the test secret. */
function signHmacJwt(alg: keyof typeof HMAC_DIGEST, payload: Record<string, unknown>): string {
  const signingInput = `${encodeSegment({ alg, typ: 'JWT' })}.${encodeSegment(payload)}`;
  const signature = createHmac(HMAC_DIGEST[alg], testConfig.jwtSecret).update(signingInput).digest('base64url');
  return `${signingInput}.${signature}`;
}

async function setUp() {
  const db = createInMemoryDb();
  const app = buildApp({ config: testConfig, db });
  const api = treaty(app);

  const register = async (name: string) => {
    const res = await api.v1.core.auth.register.post({ email: `${name}@example.com`, name, password: PASSWORD });
    expect(res.status).toBe(201);
    return required(res.data, `registration of ${name}`);
  };

  return { db, app, api, register };
}

describe('access token verification', () => {
  test('accepts only HS256, so HS384 and HS512 tokens signed with the same secret get 401', async () => {
    const { app, register } = await setUp();
    const user = await register('alg');

    const claims = {
      sub: user.user.id,
      email: user.user.email,
      role: 'user',
      exp: Math.floor(Date.now() / 1000) + 300,
    };
    const me = (token: string) =>
      app.handle(new Request('http://localhost/v1/core/auth/me', { headers: { authorization: `Bearer ${token}` } }));

    // The control: the same claims and secret, signed with HS256, are accepted.
    expect((await me(signHmacJwt('HS256', claims))).status).toBe(200);
    expect((await me(signHmacJwt('HS384', claims))).status).toBe(401);
    expect((await me(signHmacJwt('HS512', claims))).status).toBe(401);
  });

  test('signs iss and aud on new tokens but still accepts tokens issued without them', async () => {
    const { api, app, register } = await setUp();
    const user = await register('claims');
    const refreshed = await api.v1.core.auth.refresh.post({ refresh_token: user.refresh_token });
    expect(refreshed.status).toBe(200);

    for (const token of [user.access_token, required(refreshed.data, 'refresh').access_token]) {
      const [header, payload] = token.split('.');
      expect(decodeSegment(header).alg).toBe(ACCESS_TOKEN_ALGORITHM);
      expect(decodeSegment(payload).iss).toBe(ACCESS_TOKEN_ISSUER);
      expect(decodeSegment(payload).aud).toEqual([...ACCESS_TOKEN_AUDIENCE]);
    }
    expect(ACCESS_TOKEN_AUDIENCE).toContain('https://api.mikeodnis.dev/v1/core');

    // A token shaped like those issued before iss/aud were added must keep working until it expires.
    const legacy = signHmacJwt('HS256', {
      sub: user.user.id,
      email: user.user.email,
      role: 'user',
      'https://hasura.io/jwt/claims': {
        'x-hasura-default-role': 'user',
        'x-hasura-allowed-roles': ['user'],
        'x-hasura-user-id': user.user.id,
      },
      iat: Math.floor(Date.now() / 1000),
      exp: Math.floor(Date.now() / 1000) + 300,
    });
    const legacyRes = await app.handle(
      new Request('http://localhost/v1/core/auth/me', { headers: { authorization: `Bearer ${legacy}` } })
    );
    expect(legacyRes.status).toBe(200);
  });
});

describe('published OpenAPI security', () => {
  const JWT_ONLY = [{ bearerAuth: [] }];
  const JWT_OR_API_KEY = [{ bearerAuth: [] }, { apiKeyAuth: [] }];

  interface Ids {
    self: string;
    other: string;
    apiKey: string;
  }

  interface SecuredOperation {
    security: typeof JWT_ONLY | typeof JWT_OR_API_KEY;
    request: (ids: Ids, headers: Record<string, string>) => Request;
    /** Status for an admin JWT: the strongest credential, so it must always get through. */
    jwtStatus: number;
  }

  const url = (path: string) => `http://localhost/v1/core${path}`;
  const json = (headers: Record<string, string>) => ({ ...headers, 'content-type': 'application/json' });

  // Every operation the spec marks as secured. The test fails when the spec gains one that is not here.
  const SECURED: Record<string, SecuredOperation> = {
    'GET /v1/core/auth/me': {
      security: JWT_OR_API_KEY,
      request: (_ids, headers) => new Request(url('/auth/me'), { headers }),
      jwtStatus: 200,
    },
    'GET /v1/core/users/{id}': {
      security: JWT_OR_API_KEY,
      request: (ids, headers) => new Request(url(`/users/${ids.self}`), { headers }),
      jwtStatus: 200,
    },
    'POST /v1/core/auth/api-keys': {
      security: JWT_ONLY,
      request: (_ids, headers) =>
        new Request(url('/auth/api-keys'), {
          method: 'POST',
          headers: json(headers),
          body: JSON.stringify({ name: 'contract' }),
        }),
      jwtStatus: 201,
    },
    'GET /v1/core/auth/api-keys': {
      security: JWT_ONLY,
      request: (_ids, headers) => new Request(url('/auth/api-keys'), { headers }),
      jwtStatus: 200,
    },
    'DELETE /v1/core/auth/api-keys/{id}': {
      security: JWT_ONLY,
      request: (ids, headers) => new Request(url(`/auth/api-keys/${ids.apiKey}`), { method: 'DELETE', headers }),
      jwtStatus: 204,
    },
    'GET /v1/core/users': {
      security: JWT_ONLY,
      request: (_ids, headers) => new Request(url('/users'), { headers }),
      jwtStatus: 200,
    },
    'PATCH /v1/core/users/{id}': {
      security: JWT_ONLY,
      request: (ids, headers) =>
        new Request(url(`/users/${ids.self}`), {
          method: 'PATCH',
          headers: json(headers),
          body: JSON.stringify({ name: 'Renamed' }),
        }),
      jwtStatus: 200,
    },
    'DELETE /v1/core/users/{id}': {
      security: JWT_ONLY,
      request: (ids, headers) => new Request(url(`/users/${ids.other}`), { method: 'DELETE', headers }),
      jwtStatus: 204,
    },
  };

  test('JWT-only operations list bearerAuth alone, and each operation accepts exactly what it lists', async () => {
    const { db, api, app, register } = await setUp();

    const spec = await fetchSpec(app);
    const published: Record<string, unknown> = {};
    for (const [path, operations] of Object.entries(spec.paths)) {
      for (const [method, operation] of Object.entries(operations)) {
        if (operation.security !== undefined) published[`${method.toUpperCase()} ${path}`] = operation.security;
      }
    }
    expect(Object.keys(published).sort()).toEqual(Object.keys(SECURED).sort());
    for (const [operation, { security }] of Object.entries(SECURED)) {
      expect({ operation, security: published[operation] }).toEqual({ operation, security });
    }

    // An admin JWT and a `read` API key held by the same admin, so only the credential type differs.
    const admin = await register('admin');
    const other = await register('other');
    required(db.users.get(admin.user.id), 'admin row').role = 'admin';
    const adminLogin = await api.v1.core.auth.login.post({ email: 'admin@example.com', password: PASSWORD });
    const jwtHeaders = { authorization: `Bearer ${required(adminLogin.data, 'admin login').access_token}` };
    const keys = api.v1.core.auth['api-keys'];
    const readKeyRes = await keys.post({ name: 'read', scopes: ['read'] }, { headers: jwtHeaders });
    const readKey = required(readKeyRes.data, 'read key');
    const spareKeyRes = await keys.post({ name: 'spare' }, { headers: jwtHeaders });
    const spareKey = required(spareKeyRes.data, 'spare key');
    const ids: Ids = { self: admin.user.id, other: other.user.id, apiKey: spareKey.id };

    for (const [operation, entry] of Object.entries(SECURED)) {
      const anonymous = await app.handle(entry.request(ids, {}));
      expect({ operation, status: anonymous.status }).toEqual({ operation, status: 401 });

      const viaKey = await app.handle(entry.request(ids, { 'x-api-key': readKey.api_key }));
      const keyStatus = entry.security === JWT_ONLY ? 403 : 200;
      expect({ operation, status: viaKey.status }).toEqual({ operation, status: keyStatus });

      // The same key sent as `Authorization: Bearer mk_live_...` is treated the same way.
      const viaBearerKey = await app.handle(entry.request(ids, { authorization: `Bearer ${readKey.api_key}` }));
      expect({ operation, status: viaBearerKey.status }).toEqual({ operation, status: keyStatus });
    }

    // Last, because the JWT requests delete a key and a user.
    for (const [operation, entry] of Object.entries(SECURED)) {
      const viaJwt = await app.handle(entry.request(ids, jwtHeaders));
      expect({ operation, status: viaJwt.status }).toEqual({ operation, status: entry.jwtStatus });
    }
  });

  test('a JWT-only operation still answers 401, not 403, to an API key that is invalid', async () => {
    const { app } = await setUp();
    const res = await app.handle(
      new Request('http://localhost/v1/core/auth/api-keys', { headers: { 'x-api-key': `mk_live_${randomUUID()}` } })
    );
    expect(res.status).toBe(401);
  });

  test('the spec says which API key scopes do anything', async () => {
    const { app } = await setUp();
    const spec = await fetchSpec(app);

    const createKey = spec.paths['/v1/core/auth/api-keys']?.post;
    const scopes = createKey?.requestBody?.content['application/json']?.schema.properties?.scopes;
    expect(scopes?.items?.enum).toEqual(['read', 'write', 'media', 'links']);
    expect(scopes?.description).toContain('Only `read` is checked');
    expect(scopes?.description).toContain('`write`, `media` and `links` are reserved');

    const apiKeyScheme = spec.components.securitySchemes.apiKeyAuth?.description ?? '';
    expect(apiKeyScheme).toContain('GET /v1/core/auth/me and GET /v1/core/users/{id}');
    expect(apiKeyScheme).toContain('`read` scope');
  });

  test('dummy password hash cache clears on transient failure so subsequent logins recover (TLA-ts regression)', async () => {
    _resetDummyPasswordHashForTest();
    let calls = 0;
    const flakyHash = async () => {
      calls += 1;
      if (calls === 1) throw new Error('transient argon2 failure');
      return '$argon2id$v=19$m=65536,t=3,p=1$recovered';
    };

    await expect(_getDummyPasswordHashForTest(flakyHash)).rejects.toThrow('transient argon2 failure');
    await expect(_getDummyPasswordHashForTest(flakyHash)).resolves.toBe(
      '$argon2id$v=19$m=65536,t=3,p=1$recovered'
    );
    expect(calls).toBe(2);
    _resetDummyPasswordHashForTest();
  });
});
