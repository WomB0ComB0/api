import { describe, expect, test } from 'bun:test';
import { treaty } from '@elysiajs/eden';
import { createHmac, randomBytes, randomUUID } from 'node:crypto';
import { buildApp } from '../app.js';
import { ACCESS_TOKEN_ALGORITHM, ACCESS_TOKEN_AUDIENCE, ACCESS_TOKEN_ISSUER } from '../auth/tokens.js';
import { loadConfig } from '../config.js';
import { createInMemoryDb } from './support/inMemoryDb.js';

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
