import { describe, expect, test } from 'bun:test';
import { createHmac } from 'node:crypto';
import { Elysia } from 'elysia';
import { buildApp } from '../app.js';
import { loadConfig } from '../config.js';
import type { Database } from '../db.js';
import {
  classifyCorePolicy,
  type CoreRateLimitPolicyName,
  createRateLimitPlugin,
  type DistributedStore,
  extractTrustedClientIp,
  normalizePolicyPath,
  RateLimitMetricsTracker,
  resolveRateLimitIdentity,
} from '../plugins/rateLimit.js';

function makeHs256Jwt(secret: string, sub: string, expOffsetSec = 300): string {
  const header = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
  const payload = Buffer.from(
    JSON.stringify({ sub, exp: Math.floor(Date.now() / 1000) + expOffsetSec })
  ).toString('base64url');
  const sig = createHmac('sha256', secret).update(`${header}.${payload}`).digest('base64url');
  return `${header}.${payload}.${sig}`;
}

describe('Core Distributed Rate Limiter Plugin', () => {
  const secret = 'test-secret-with-at-least-thirty-two-bytes!';

  test('classifies routes into auth, auth-keys, write, read, and exempt health/docs', () => {
    const opts = { max: 100, windowMs: 60_000, authMax: 10, writeMax: 30 };
    expect(classifyCorePolicy('GET', '/v1/core/health', opts)).toBeNull();
    expect(classifyCorePolicy('GET', '/v1/core/health/ready', opts)).toBeNull();
    expect(classifyCorePolicy('GET', '/v1/core/openapi.json', opts)).toBeNull();
    expect(classifyCorePolicy('OPTIONS', '/v1/core/users', opts)).toBeNull();
    expect(classifyCorePolicy('POST', '/v1/core/auth/login', opts)?.name).toBe('auth');
    expect(classifyCorePolicy('POST', '/v1/core/auth/register', opts)?.name).toBe('auth');
    expect(classifyCorePolicy('POST', '/v1/core/auth/api-keys', opts)?.name).toBe('auth-keys');
    expect(classifyCorePolicy('PATCH', '/v1/core/users/123', opts)?.name).toBe('write');
    expect(classifyCorePolicy('GET', '/v1/core/users', opts)?.name).toBe('read');
  });

  test('resolves identity by hashed API key or verified JWT sub (never raw secret) before IP', () => {
    const rawKey = 'mk_live_very_secret_key_value_12345';
    const apiKeyReq = new Request('http://localhost/v1/core/users', {
      headers: { 'x-api-key': rawKey, 'x-real-ip': '203.0.113.10' },
    });
    const apiKeyId = resolveRateLimitIdentity(apiKeyReq, secret);
    expect(apiKeyId).toMatch(/^apikey:[0-9a-f]{16}$/);
    expect(apiKeyId).not.toContain('mk_live_');

    const jwt = makeHs256Jwt(secret, 'user-abc-123');
    const jwtReq = new Request('http://localhost/v1/core/users', {
      headers: { authorization: `Bearer ${jwt}`, 'x-real-ip': '203.0.113.10' },
    });
    expect(resolveRateLimitIdentity(jwtReq, secret)).toBe('user:user-abc-123');

    // Tampered JWT must NOT be trusted for identity keying -> falls back to IP
    const badJwtReq = new Request('http://localhost/v1/core/users', {
      headers: { authorization: `Bearer ${jwt}tampered`, 'x-real-ip': '203.0.113.10' },
    });
    expect(resolveRateLimitIdentity(badJwtReq, secret)).toBe('ip:203.0.113.10');
  });

  test('emits IETF RateLimit-* + RateLimit-Policy + Retry-After headers and enforces strict auth limits', async () => {
    let clock = 60_000;
    const metrics = new RateLimitMetricsTracker('memory');
    const app = new Elysia()
      .use(
        createRateLimitPlugin({
          max: 100,
          authMax: 2,
          windowMs: 60_000,
          jwtSecret: secret,
          metrics,
          now: () => clock,
        })
      )
      .post('/v1/core/auth/login', () => ({ ok: true }))
      .get('/v1/core/health', () => ({ status: 'healthy' }));

    const req = () =>
      new Request('http://localhost/v1/core/auth/login', {
        method: 'POST',
        headers: { 'x-forwarded-for': '198.51.100.5, 100.64.0.10' },
      });

    const r1 = await app.handle(req());
    expect(r1.status).toBe(200);
    expect(r1.headers.get('ratelimit-limit')).toBe('2');
    expect(r1.headers.get('ratelimit-remaining')).toBe('1');
    expect(r1.headers.get('ratelimit-policy')).toBe('2;w=60');
    expect(r1.headers.get('x-ratelimit-limit')).toBe('2');

    const r2 = await app.handle(req());
    expect(r2.status).toBe(200);
    expect(r2.headers.get('ratelimit-remaining')).toBe('0');

    const r3 = await app.handle(req());
    expect(r3.status).toBe(429);
    expect(r3.headers.get('retry-after')).toBeTruthy();
    const body = (await r3.json()) as { error: string; policy: string };
    expect(body.policy).toBe('auth');

    // Spoofed CF-Connecting-IP, X-Real-IP, leftmost XFF, and random X-API-Key MUST NOT bypass auth limit!
    const spoofedBypass = await app.handle(
      new Request('http://localhost/v1/core/auth/login', {
        method: 'POST',
        headers: {
          'cf-connecting-ip': '203.0.113.250',
          'x-real-ip': '203.0.113.251',
          'x-forwarded-for': '203.0.113.252, 198.51.100.5, 100.64.0.10',
          'x-api-key': 'mk_live_random_spoofed_bypass_attempt_999',
        },
      })
    );
    expect(spoofedBypass.status).toBe(429);

    // Health endpoint stays exempt even when client is rate-limited
    const health = await app.handle(
      new Request('http://localhost/v1/core/health', {
        headers: { 'x-forwarded-for': '198.51.100.5, 100.64.0.10' },
      })
    );
    expect(health.status).toBe(200);

    const snap = metrics.snapshot();
    expect(snap.evaluated).toBe(4);
    expect(snap.allowed).toBe(2);
    expect(snap.limited_429).toBe(2);
    expect(snap.limited_by_policy['auth']).toBe(2);
  });

  test('trips circuit breaker on distributed store failures and enforces strict local fallback', async () => {
    let clock = 120_000;
    let storeCalls = 0;
    const failingStore: DistributedStore = {
      async consume() {
        storeCalls += 1;
        const err = new Error('timeout');
        err.name = 'TimeoutError';
        throw err;
      },
    };
    const metrics = new RateLimitMetricsTracker('redis');
    const app = new Elysia()
      .use(
        createRateLimitPlugin({
          max: 100,
          authMax: 4, // localFallbackLimit = 2
          windowMs: 60_000,
          distributedStore: failingStore,
          circuitFailureThreshold: 2,
          circuitCooldownMs: 30_000,
          metrics,
          now: () => clock,
        })
      )
      .post('/v1/core/auth/login', () => ({ ok: true }));

    const makeReq = () =>
      new Request('http://localhost/v1/core/auth/login', {
        method: 'POST',
        headers: { 'x-real-ip': '203.0.113.99' },
      });

    // 1st & 2nd timeout -> trip circuit breaker, allowed by local strict fallback (cap = 2)
    expect((await app.handle(makeReq())).status).toBe(200);
    clock += 100;
    expect((await app.handle(makeReq())).status).toBe(200);
    expect(storeCalls).toBe(2);

    // 3rd request during cooldown -> skips failing store AND blocked by local strict fallback!
    clock += 100;
    const blocked = await app.handle(makeReq());
    expect(blocked.status).toBe(429);
    expect(storeCalls).toBe(2);

    const snap = metrics.snapshot();
    expect(snap.store_timeouts).toBe(2);
    expect(snap.circuit_open_trips).toBe(1);
    expect(snap.local_fallback_hits).toBe(3);
    expect(snap.limited_429).toBe(1);
  });

  test('extracts rightmost non-private XFF hop and blocks fake X-API-Key rotation bypass on non-auth routes', async () => {
    // Spoofed CF-Connecting-IP, X-Real-IP, and leftmost XFF hop must all be ignored behind private mesh proxies
    const spoofReq = new Request('http://localhost/v1/core/users', {
      headers: {
        'cf-connecting-ip': '1.1.1.1',
        'x-real-ip': '2.2.2.2',
        'x-forwarded-for': '3.3.3.3, 198.51.100.42, 100.64.1.2, ::ffff:10.0.0.5, fd12:3456::1',
      },
    });
    expect(extractTrustedClientIp(spoofReq)).toBe('198.51.100.42');

    // Authorization: Bearer mk_live_* maps to the exact same apikey:<hash> bucket as X-API-Key
    const rawKey = 'mk_live_consistent_bucket_key_12345678';
    const xApiKeyId = resolveRateLimitIdentity(
      new Request('http://localhost/v1/core/users', { headers: { 'x-api-key': rawKey } }),
      secret,
      Date.now(),
      'read'
    );
    const bearerApiKeyId = resolveRateLimitIdentity(
      new Request('http://localhost/v1/core/users', { headers: { authorization: `Bearer ${rawKey}` } }),
      secret,
      Date.now(),
      'read'
    );
    expect(bearerApiKeyId).toBe(xApiKeyId);

    // Rotating random fake mk_live_* API keys from one IP must NOT bypass read/write rate limits
    let clock = 180_000;
    const app = new Elysia()
      .use(
        createRateLimitPlugin({
          max: 2,
          windowMs: 60_000,
          jwtSecret: secret,
          now: () => clock,
        })
      )
      .get('/v1/core/auth/me', () => ({ ok: true }));

    for (let i = 0; i < 2; i += 1) {
      const res = await app.handle(
        new Request('http://localhost/v1/core/auth/me', {
          headers: {
            'x-forwarded-for': '198.51.100.77, 10.0.0.1',
            'x-api-key': `mk_live_fake_rotating_key_${String(i).padStart(16, '0')}`,
          },
        })
      );
      expect(res.status).toBe(200);
    }

    // 3rd request with a brand-new random mk_live_* key from the same IP is still blocked by outer IP bucket!
    const blocked = await app.handle(
      new Request('http://localhost/v1/core/auth/me', {
        headers: {
          'x-forwarded-for': '198.51.100.77, 10.0.0.1',
          'x-api-key': 'mk_live_fake_rotating_key_brand_new_9999',
        },
      })
    );
    expect(blocked.status).toBe(429);
  });
});

describe('Auth rate-limit policy for every spelling the router dispatches to an auth handler', () => {
  const secret = 'test-secret-with-at-least-thirty-two-bytes!';
  const opts = { max: 100, windowMs: 60_000, authMax: 10, writeMax: 30 };
  const policyOf = async (res: Response) => ((await res.json()) as { policy: string }).policy;

  function createLoginApp() {
    return new Elysia()
      .use(
        createRateLimitPlugin({
          max: 100,
          authMax: 2,
          writeMax: 50,
          windowMs: 60_000,
          jwtSecret: secret,
          now: () => 300_000,
        })
      )
      .post('/v1/core/auth/login', () => ({ ok: true }));
  }

  test('normalizes request paths for policy matching', () => {
    expect(normalizePolicyPath('/v1/core/auth/login/')).toBe('/v1/core/auth/login');
    expect(normalizePolicyPath('/v1/core/auth/login///')).toBe('/v1/core/auth/login');
    expect(normalizePolicyPath('//v1//core///auth/login')).toBe('/v1/core/auth/login');
    expect(normalizePolicyPath('/v1/core/auth/%6Cogin')).toBe('/v1/core/auth/login');
    expect(normalizePolicyPath('/v1/core/auth/login%2F')).toBe('/v1/core/auth/login%2F');
    expect(normalizePolicyPath('/')).toBe('/');
    expect(normalizePolicyPath('//')).toBe('/');
  });

  test('classifies every spelling of the public auth endpoints as auth', () => {
    for (const path of [
      '/v1/core/auth/login/',
      '/v1/core/auth/register//',
      '/v1/core//auth/refresh',
      '//v1/core/auth/logout/',
      '/v1/core/auth/%6Cogin',
    ]) {
      expect(classifyCorePolicy('POST', path, opts)?.name).toBe('auth');
    }
    // The matched route decides even when the request path does not look like an auth path.
    expect(classifyCorePolicy('POST', '/xy/v1/core/auth/login', opts, '/v1/core/auth/login')?.name).toBe('auth');
    // Paths that only start with an auth path belong to other routes.
    expect(classifyCorePolicy('POST', '/v1/core/auth/login-history', opts)?.name).toBe('write');
    expect(classifyCorePolicy('POST', '/v1/core/auth/login/extra', opts)?.name).toBe('write');
    expect(classifyCorePolicy('OPTIONS', '/v1/core/auth/login/', opts, '/v1/core/auth/login')).toBeNull();
  });

  test('ordinary routes keep their existing policy', () => {
    const cases: Array<[method: string, path: string, route: string, expected: CoreRateLimitPolicyName | null]> = [
      ['GET', '/v1/core/health', '/v1/core/health', null],
      ['GET', '/v1/core/health/ready', '/v1/core/health/ready', null],
      ['GET', '/v1/core/openapi.json', '/v1/core/openapi.json', null],
      ['GET', '/v1/core/docs', '/v1/core/docs', null],
      ['POST', '/v1/core/auth/api-keys', '/v1/core/auth/api-keys', 'auth-keys'],
      ['DELETE', '/v1/core/auth/api-keys/0b7c', '/v1/core/auth/api-keys/:id', 'auth-keys'],
      ['GET', '/v1/core/auth/me', '/v1/core/auth/me', 'read'],
      ['GET', '/v1/core/users', '/v1/core/users', 'read'],
      ['PATCH', '/v1/core/users/123', '/v1/core/users/:id', 'write'],
      ['DELETE', '/v1/core/users/123/', '/v1/core/users/:id', 'write'],
    ];
    for (const [method, path, route, expected] of cases) {
      expect(classifyCorePolicy(method, path, opts, route)?.name ?? null).toBe(expected);
      expect(classifyCorePolicy(method, path, opts)?.name ?? null).toBe(expected);
    }
  });

  test('exempt and API-key checks follow the matched route when the request path is spelled differently', () => {
    const cases: Array<[method: string, path: string, route: string, expected: CoreRateLimitPolicyName | null]> = [
      ['GET', '/v1/core/health/', '/v1/core/health', null],
      ['GET', '/xy/v1/core/health/ready', '/v1/core/health/ready', null],
      ['POST', '/xy/v1/core/auth/api-keys', '/v1/core/auth/api-keys', 'auth-keys'],
      ['GET', '/v1/core/auth/api-keys/', '/v1/core/auth/api-keys', 'auth-keys'],
      ['DELETE', '/xy/v1/core/auth/api-keys/0b7c', '/v1/core/auth/api-keys/:id', 'auth-keys'],
    ];
    for (const [method, path, route, expected] of cases) {
      expect(classifyCorePolicy(method, path, opts, route)?.name ?? null).toBe(expected);
    }
    // Without a matched route the request path is used, as before.
    expect(classifyCorePolicy('GET', '/v1/core/health/', opts)?.name).toBe('read');
    expect(classifyCorePolicy('POST', '/xy/v1/core/auth/api-keys', opts)?.name).toBe('write');
  });

  // Elysia 1.4 routes each of these URLs to the login handler (the last two because its request-path
  // extraction expects a host name of at least four characters).
  const routedSpellings: Array<[label: string, url: string]> = [
    ['trailing slash', 'http://localhost/v1/core/auth/login/'],
    ['duplicate slash', 'http://abc//v1/core/auth/login'],
    ['short extra leading segment', 'http://a/xy/v1/core/auth/login'],
  ];
  for (const [label, url] of routedSpellings) {
    for (const withJwt of [false, true]) {
      test(`${label}: login is limited per client IP ${withJwt ? 'with' : 'without'} a valid Bearer JWT`, async () => {
        const app = createLoginApp();
        const send = (attempt: number) =>
          app.handle(
            new Request(url, {
              method: 'POST',
              headers: {
                'x-forwarded-for': '198.51.100.20, 100.64.0.10',
                // A different valid user token on every attempt must not open a new bucket.
                ...(withJwt ? { authorization: `Bearer ${makeHs256Jwt(secret, `user-${attempt}`)}` } : {}),
              },
            })
          );

        for (let attempt = 0; attempt < 2; attempt += 1) {
          const res = await send(attempt);
          expect(res.status).toBe(200);
          expect(res.headers.get('ratelimit-limit')).toBe('2');
        }
        const blocked = await send(2);
        expect(blocked.status).toBe(429);
        expect(await policyOf(blocked)).toBe('auth');
      });
    }
  }

  test('other routes reached through an unusual spelling get the policy of the route they reach', async () => {
    const app = new Elysia()
      .use(
        createRateLimitPlugin({
          max: 100,
          authMax: 2,
          writeMax: 50,
          windowMs: 60_000,
          jwtSecret: secret,
          now: () => 300_000,
        })
      )
      .get('/v1/core/health', () => ({ ok: true }))
      .post('/v1/core/auth/api-keys', () => ({ ok: true }));
    const headers = { authorization: `Bearer ${makeHs256Jwt(secret, 'user-k')}` };

    // `auth-keys` allows min(20, writeMax) requests per window instead of the `write` policy's 50.
    const apiKeys = await app.handle(new Request('http://a/xy/v1/core/auth/api-keys', { method: 'POST', headers }));
    expect(apiKeys.status).toBe(200);
    expect(apiKeys.headers.get('ratelimit-limit')).toBe('20');

    const health = await app.handle(new Request('http://localhost/v1/core/health/'));
    expect(health.status).toBe(200);
    expect(health.headers.get('ratelimit-limit')).toBeNull();
  });

  test('duplicate-slash spellings are either not routed or limited under the auth policy', async () => {
    const app = createLoginApp();
    for (const url of [
      'http://localhost/v1/core//auth/login',
      'http://localhost//v1/core/auth/login',
      'http://localhost/v1/core/auth//login',
    ]) {
      const res = await app.handle(
        new Request(url, { method: 'POST', headers: { authorization: `Bearer ${makeHs256Jwt(secret, 'user-x')}` } })
      );
      if (res.status === 404) {
        expect(res.headers.get('ratelimit-limit')).toBeNull();
      } else {
        expect(res.headers.get('ratelimit-limit')).toBe('2');
      }
    }
  });

  test('all spellings of the login endpoint share one bucket per client IP', async () => {
    const app = createLoginApp();
    const headers = { 'x-forwarded-for': '198.51.100.30, 100.64.0.10' };
    const canonical = await app.handle(new Request('http://localhost/v1/core/auth/login', { method: 'POST', headers }));
    expect(canonical.status).toBe(200);
    const trailing = await app.handle(
      new Request('http://localhost/v1/core/auth/login/', {
        method: 'POST',
        headers: { ...headers, authorization: `Bearer ${makeHs256Jwt(secret, 'user-a')}` },
      })
    );
    expect(trailing.status).toBe(200);
    const blocked = await app.handle(new Request('http://abc//v1/core/auth/login', { method: 'POST', headers }));
    expect(blocked.status).toBe(429);
  });

  test('the core app limits a trailing-slash login with a valid Bearer JWT by client IP', async () => {
    const config = loadConfig({ NODE_ENV: 'test', JWT_SECRET: secret, RATE_LIMIT_AUTH_MAX: '2' });
    const db: Database = {
      query: async () => ({ rows: [], rowCount: 0 }),
      healthCheck: async () => true,
      close: async () => {},
    };
    const app = buildApp({ config, db, enableRateLimitInTest: true });
    const login = (attempt: number) =>
      app.handle(
        new Request('http://localhost/v1/core/auth/login/', {
          method: 'POST',
          headers: {
            'content-type': 'application/json',
            'x-forwarded-for': '198.51.100.40, 100.64.0.10',
            authorization: `Bearer ${makeHs256Jwt(secret, `user-${attempt}`)}`,
          },
          body: JSON.stringify({ email: 'nobody@example.com', password: 'not-the-password' }),
        })
      );

    for (let attempt = 0; attempt < 2; attempt += 1) {
      const res = await login(attempt);
      expect(res.status).toBe(401);
      expect(res.headers.get('ratelimit-limit')).toBe('2');
    }
    const blocked = await login(2);
    expect(blocked.status).toBe(429);
    expect(await policyOf(blocked)).toBe('auth');
  });

  test('ordinary routes keep their policy and JWT keying through the plugin', async () => {
    const app = new Elysia()
      .use(
        createRateLimitPlugin({
          max: 5,
          authMax: 2,
          writeMax: 3,
          windowMs: 60_000,
          jwtSecret: secret,
          now: () => 300_000,
        })
      )
      .get('/v1/core/users', () => ({ ok: true }))
      .patch('/v1/core/users/:id', () => ({ ok: true }));
    const headers = (sub: string) => ({
      'x-forwarded-for': '198.51.100.50, 100.64.0.10',
      authorization: `Bearer ${makeHs256Jwt(secret, sub)}`,
    });

    const read = await app.handle(new Request('http://localhost/v1/core/users', { headers: headers('user-a') }));
    expect(read.status).toBe(200);
    expect(read.headers.get('ratelimit-limit')).toBe('5');

    // Writes stay keyed by the verified JWT subject: two users behind one IP have separate buckets.
    for (const sub of ['user-a', 'user-b']) {
      for (let attempt = 0; attempt < 3; attempt += 1) {
        const res = await app.handle(
          new Request('http://localhost/v1/core/users/123/', { method: 'PATCH', headers: headers(sub) })
        );
        expect(res.status).toBe(200);
        expect(res.headers.get('ratelimit-limit')).toBe('3');
      }
    }
    const blocked = await app.handle(
      new Request('http://localhost/v1/core/users/123', { method: 'PATCH', headers: headers('user-a') })
    );
    expect(blocked.status).toBe(429);
    expect(await policyOf(blocked)).toBe('write');
  });

  test('does not allow a Window-0 Redis failure to wipe Window-1 local fallback limits (TLA-ts regression)', async () => {
    let clock = 59_500; // near end of Window 0 ([0, 60_000))
    let rejectSlow!: (err: Error) => void;
    let calls = 0;

    const flakyStore: DistributedStore = {
      consume() {
        calls += 1;
        if (calls === 1) {
          return new Promise((_, reject) => {
            rejectSlow = reject;
          });
        }
        return Promise.reject(new Error('redis down'));
      },
    };

    const app = new Elysia()
      .use(
        createRateLimitPlugin({
          max: 10,
          authMax: 4, // localFallbackLimit = ceil(4 / 2) = 2
          windowMs: 60_000,
          distributedStore: flakyStore,
          circuitFailureThreshold: 1,
          circuitCooldownMs: 30_000,
          now: () => clock,
        })
      )
      .post('/v1/core/auth/login', () => ({ ok: true }));

    const req = () =>
      new Request('http://localhost/v1/core/auth/login', {
        method: 'POST',
        headers: { 'x-forwarded-for': '203.0.113.77' },
      });

    // Request 1 starts in Window 0 and stalls on Redis
    const slowRes = app.handle(req());

    // Clock advances into Window 1; circuit trips and local fallback fills Window 1 to limit=2
    clock = 61_000;
    expect((await app.handle(req())).status).toBe(200);
    expect((await app.handle(req())).status).toBe(200);
    expect((await app.handle(req())).status).toBe(429);

    // Request 1 now errors in Window 1 and falls back: must NOT wipe Window 1's bucket!
    rejectSlow(new Error('redis timed out'));
    expect((await slowRes).status).toBe(429);

    // Window 1 must remain strictly rate-limited
    expect((await app.handle(req())).status).toBe(429);
  });
});
