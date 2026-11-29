import { describe, expect, test } from 'bun:test';
import { treaty } from '@elysiajs/eden';
import { createHmac, randomUUID } from 'node:crypto';
import { buildApp } from '../app.js';
import { loadConfig } from '../config.js';
import type { Database } from '../db.js';
import { SCALAR_BUNDLE } from '../plugins/docs.js';
import { createInMemoryDb } from './support/inMemoryDb.js';

function decodeJwtPayload(token: string): Record<string, unknown> {
  const [, payload] = token.split('.');
  return JSON.parse(Buffer.from(payload!, 'base64url').toString('utf8'));
}

describe('Core API Service (Elysia + Eden Treaty)', () => {
  const testConfig = loadConfig({
    NODE_ENV: 'test',
    JWT_SECRET: 'test-secret-with-at-least-thirty-two-bytes!',
  });

  test('health, readiness, and OpenAPI endpoints', async () => {
    const db = createInMemoryDb();
    const app = buildApp({ config: testConfig, db });
    const api = treaty(app);

    const health = await api.v1.core.health.get();
    expect(health.status).toBe(200);
    expect(health.data?.status).toBe('healthy');
    expect(health.data?.service).toBe('core');

    const ready = await api.v1.core.health.ready.get();
    expect(ready.status).toBe(200);
    expect(ready.data?.status).toBe('ready');

    db.setHealthy(false);
    const notReady = await api.v1.core.health.ready.get();
    expect(notReady.status).toBe(503);
    expect(notReady.error?.value).toMatchObject({ status: 'not_ready' });

    // Single-flight readiness cache coalesces concurrent/rapid probes to prevent DB pool amplification
    let healthChecks = 0;
    const countingDb: Database = {
      ...db,
      async healthCheck() {
        healthChecks += 1;
        return true;
      },
    };
    const cachedApp = buildApp({ config: testConfig, db: countingDb, readyCacheTtlMs: 2_000 });
    const responses = await Promise.all(
      Array.from({ length: 6 }, () => cachedApp.handle(new Request('http://localhost/v1/core/health/ready')))
    );
    for (const r of responses) expect(r.status).toBe(200);
    expect(healthChecks).toBe(1);

    const openapiRes = await app.handle(new Request('http://localhost/v1/core/openapi.json'));
    expect(openapiRes.status).toBe(200);
    const spec = (await openapiRes.json()) as { openapi: string; paths: Record<string, unknown> };
    expect(spec.openapi).toMatch(/^3\./);
    expect(spec.paths['/v1/core/auth/login']).toBeDefined();
    expect(spec.paths['/v1/core/users']).toBeDefined();
    expect(spec.paths['/v1/core/status']).toBeDefined();
    expect(spec.paths['/v1/core/version']).toBeDefined();
    expect(spec.paths['/v1/core/info']).toBeDefined();

    // Regression check: Scalar must point to root-relative /v1/core/openapi.json (leading slash)
    const docsRes = await app.handle(new Request('http://localhost/v1/core/docs'));
    expect(docsRes.status).toBe(200);
    const docsHtml = await docsRes.text();
    expect(docsHtml).toContain('/v1/core/openapi.json');
    expect(docsHtml).not.toContain('&quot;url&quot;:&quot;v1/core/openapi.json&quot;');
    expect(spec.paths['/v1/core/docs']).toBeUndefined();
  });

  test('docs page loads one pinned Scalar bundle with SRI, and its CSP allows only that file', async () => {
    const app = buildApp({ config: testConfig, db: createInMemoryDb() });

    // An exact release of the package's own browser build: never a dist-tag such as @latest, and not
    // a CDN-generated .min.js, whose bytes the CDN may change.
    expect(SCALAR_BUNDLE.url).toMatch(
      /^https:\/\/cdn\.jsdelivr\.net\/npm\/@scalar\/api-reference@\d+\.\d+\.\d+\/dist\/browser\/standalone\.js$/
    );
    expect(SCALAR_BUNDLE.integrity).toMatch(/^sha384-[A-Za-z0-9+/]{64}$/);

    const docsRes = await app.handle(new Request('http://localhost/v1/core/docs'));
    expect(docsRes.status).toBe(200);
    expect(docsRes.headers.get('content-type')).toBe('text/html; charset=utf-8');
    const docsHtml = await docsRes.text();
    const scriptSrcs = [...docsHtml.matchAll(/<script\b[^>]*\bsrc="([^"]+)"/g)].map((match) => match[1]);
    expect(scriptSrcs).toEqual([SCALAR_BUNDLE.url]);
    expect(docsHtml).toContain(
      `<script src="${SCALAR_BUNDLE.url}" integrity="${SCALAR_BUNDLE.integrity}" crossorigin="anonymous"></script>`
    );

    const scriptSrc = (docsRes.headers.get('content-security-policy') ?? '')
      .split(';')
      .map((directive) => directive.trim().split(/\s+/))
      .find(([name]) => name === 'script-src');
    expect(scriptSrc).toEqual(['script-src', "'self'", "'unsafe-inline'", SCALAR_BUNDLE.url]);
  });

  test('utility endpoints, HEAD probes, security headers, Server-Timing, and X-Request-ID', async () => {
    const db = createInMemoryDb();
    const app = buildApp({ config: testConfig, db });
    const api = treaty(app);

    const statusRes = await api.v1.core.status.get();
    expect(statusRes.status).toBe(200);
    expect(statusRes.data?.status).toBe('ok');

    // /status is public: it names the service and version, and nothing about the runtime, the
    // environment or the rate limiter.
    const rawStatus = await app.handle(new Request('http://localhost/v1/core/status'));
    expect(rawStatus.headers.get('cache-control')).toBe('no-store');
    expect(await rawStatus.json()).toEqual({ status: 'ok', service: 'core', version: '1.0.0' });

    const versionRes = await api.v1.core.version.get();
    expect(versionRes.status).toBe(200);
    expect(versionRes.data?.version).toBe('1.0.0');

    const infoRes = await api.v1.core.info.get();
    expect(infoRes.status).toBe(200);
    expect(infoRes.data?.cdn_url).toBe('https://cdn.mikeodnis.dev');

    // HEAD probes & security/observability headers
    const rawHealth = await app.handle(new Request('http://localhost/v1/core/health'));
    expect(rawHealth.status).toBe(200);
    expect(rawHealth.headers.get('cache-control')).toBe('no-store');
    expect(rawHealth.headers.get('x-frame-options')).toBe('DENY');
    expect(rawHealth.headers.get('x-content-type-options')).toBe('nosniff');
    expect(rawHealth.headers.get('strict-transport-security')).toContain('max-age=31536000');
    expect(rawHealth.headers.get('content-security-policy')).toContain("default-src 'self'");
    expect(rawHealth.headers.get('x-request-id')).toBeTruthy();
    expect(rawHealth.headers.get('server-timing')).toBeTruthy();

    const headHealth = await app.handle(new Request('http://localhost/v1/core/health', { method: 'HEAD' }));
    expect(headHealth.status).toBe(200);

    const headStatus = await app.handle(new Request('http://localhost/v1/core/status', { method: 'HEAD' }));
    expect(headStatus.status).toBe(200);
  });

  test('auth register, login, Hasura JWT claims, refresh rotation, and logout', async () => {
    const db = createInMemoryDb();
    const app = buildApp({ config: testConfig, db });
    const api = treaty(app);

    // Register executes in 1 atomic CTE query
    db.resetQueryCount();
    const reg = await api.v1.core.auth.register.post({
      email: 'Mike@Example.com',
      name: 'Mike',
      password: 'StrongPassword123!',
    });
    expect(reg.status).toBe(201);
    expect(db.getQueryCount()).toBe(1);

    const regData = reg.data!;
    expect(regData.user.email).toBe('mike@example.com');

    const decoded = decodeJwtPayload(regData.access_token);
    expect(decoded['sub']).toBe(regData.user.id);
    expect(decoded['https://hasura.io/jwt/claims']).toEqual({
      'x-hasura-default-role': 'user',
      'x-hasura-allowed-roles': ['user'],
      'x-hasura-user-id': regData.user.id,
    });

    const dup = await api.v1.core.auth.register.post({
      email: 'mike@example.com',
      name: 'Mike2',
      password: 'StrongPassword123!',
    });
    expect(dup.status).toBe(409);

    const badLogin = await api.v1.core.auth.login.post({
      email: 'mike@example.com',
      password: 'WrongPassword!',
    });
    expect(badLogin.status).toBe(401);

    const login = await api.v1.core.auth.login.post({
      email: 'mike@example.com',
      password: 'StrongPassword123!',
    });
    expect(login.status).toBe(200);
    const refreshToken = login.data!.refresh_token;

    // Refresh rotation executes in 1 atomic CTE query (no TOCTOU race)
    db.resetQueryCount();
    const refreshed = await api.v1.core.auth.refresh.post({ refresh_token: refreshToken });
    expect(refreshed.status).toBe(200);
    expect(db.getQueryCount()).toBe(1);
    const rotatedRefresh = refreshed.data!.refresh_token;
    expect(rotatedRefresh).not.toBe(refreshToken);

    const replay = await api.v1.core.auth.refresh.post({ refresh_token: refreshToken });
    expect(replay.status).toBe(401);

    const logout = await api.v1.core.auth.logout.post({ refresh_token: rotatedRefresh });
    expect(logout.status).toBe(204);

    const afterLogout = await api.v1.core.auth.refresh.post({ refresh_token: rotatedRefresh });
    expect(afterLogout.status).toBe(401);
  });

  test('users RBAC, API key auth, and O(1) N+1-free query counts', async () => {
    const db = createInMemoryDb();
    const app = buildApp({ config: testConfig, db });
    const api = treaty(app);

    const unauth = await api.v1.core.users.get();
    expect(unauth.status).toBe(401);

    const reg1 = await api.v1.core.auth.register.post({
      email: 'u1@example.com',
      name: 'User One',
      password: 'StrongPassword123!',
    });
    const u1 = reg1.data!;

    const reg2 = await api.v1.core.auth.register.post({
      email: 'u2@example.com',
      name: 'User Two',
      password: 'StrongPassword123!',
    });
    const u2 = reg2.data!;

    const listForbidden = await api.v1.core.users.get({
      headers: { authorization: `Bearer ${u1.access_token}` },
    });
    expect(listForbidden.status).toBe(403);

    const crossRead = await api.v1.core.users({ id: u2.user.id }).get({
      headers: { authorization: `Bearer ${u1.access_token}` },
    });
    expect(crossRead.status).toBe(403);

    const patchSelf = await api.v1.core.users({ id: u1.user.id }).patch(
      { name: 'Updated One' },
      { headers: { authorization: `Bearer ${u1.access_token}` } }
    );
    expect(patchSelf.status).toBe(200);
    expect(patchSelf.data?.name).toBe('Updated One');

    // Whitespace-only names must be rejected (400) rather than persisted as empty strings
    const whitespacePatch = await api.v1.core.users({ id: u1.user.id }).patch(
      { name: '   ' },
      { headers: { authorization: `Bearer ${u1.access_token}` } }
    );
    expect(whitespacePatch.status).toBe(400);

    const whitespaceKey = await api.v1.core.auth['api-keys'].post(
      { name: '   ', scopes: ['read'] },
      { headers: { authorization: `Bearer ${u1.access_token}` } }
    );
    expect(whitespaceKey.status).toBe(400);

    // Create 10 API keys to test list query count
    let rawKey = '';
    let keyId = '';
    for (let i = 0; i < 10; i++) {
      const keyRes = await api.v1.core.auth['api-keys'].post(
        { name: `script-${i}`, scopes: ['read', 'media'] },
        { headers: { authorization: `Bearer ${u1.access_token}` } }
      );
      expect(keyRes.status).toBe(201);
      if (i === 0) {
        rawKey = keyRes.data!.api_key;
        keyId = keyRes.data!.id;
      }
    }
    expect(rawKey).toStartWith('mk_live_');

    // Listing 10 API keys = exactly 1 SQL query (zero N+1)
    db.resetQueryCount();
    const listKeys = await api.v1.core.auth['api-keys'].get({
      headers: { authorization: `Bearer ${u1.access_token}` },
    });
    expect(listKeys.status).toBe(200);
    expect(listKeys.data?.api_keys).toHaveLength(10);
    expect(db.getQueryCount()).toBe(1);

    // Authenticating with API key + fetching /auth/me = 1 atomic key auth query + 1 profile query = 2 total
    db.resetQueryCount();
    const meViaKey = await api.v1.core.auth.me.get({
      headers: { 'x-api-key': rawKey },
    });
    expect(meViaKey.status).toBe(200);
    expect(meViaKey.data?.id).toBe(u1.user.id);
    expect(db.getQueryCount()).toBe(2);

    // Scoped API keys must NEVER be able to mint, list, or revoke API keys (privilege escalation guard)
    const keyMintViaKey = await api.v1.core.auth['api-keys'].post(
      { name: 'escalated', scopes: ['write', 'media', 'links'] },
      { headers: { 'x-api-key': rawKey } }
    );
    expect(keyMintViaKey.status).toBe(403);

    const keyListViaKey = await api.v1.core.auth['api-keys'].get({
      headers: { 'x-api-key': rawKey },
    });
    expect(keyListViaKey.status).toBe(403);

    const keyRevokeViaKey = await api.v1.core.auth['api-keys']({ id: keyId }).delete(undefined, {
      headers: { 'x-api-key': rawKey },
    });
    expect(keyRevokeViaKey.status).toBe(403);

    // Scoped API keys without 'read' scope must be denied on /auth/me and /users/:id
    const linksOnlyKey = await api.v1.core.auth['api-keys'].post(
      { name: 'links-only', scopes: ['links'] },
      { headers: { authorization: `Bearer ${u1.access_token}` } }
    );
    expect(linksOnlyKey.status).toBe(201);

    const meWithoutReadScope = await api.v1.core.auth.me.get({
      headers: { 'x-api-key': linksOnlyKey.data!.api_key },
    });
    expect(meWithoutReadScope.status).toBe(403);

    const userWithoutReadScope = await api.v1.core.users({ id: u1.user.id }).get({
      headers: { 'x-api-key': linksOnlyKey.data!.api_key },
    });
    expect(userWithoutReadScope.status).toBe(403);

    // Duplicate scopes on API key creation must be rejected (400)
    const dupScopeKey = await api.v1.core.auth['api-keys'].post(
      { name: 'dup-scopes', scopes: ['read', 'read'] },
      { headers: { authorization: `Bearer ${u1.access_token}` } }
    );
    expect(dupScopeKey.status).toBe(400);

    // JWT signed with the real secret but missing `exp` must be rejected (401)
    const expLessHeader = Buffer.from(JSON.stringify({ alg: 'HS256', typ: 'JWT' })).toString('base64url');
    const expLessPayload = Buffer.from(
      JSON.stringify({ sub: u1.user.id, email: u1.user.email, role: 'user' })
    ).toString('base64url');
    const expLessSig = createHmac('sha256', testConfig.jwtSecret)
      .update(`${expLessHeader}.${expLessPayload}`)
      .digest('base64url');
    const expLessJwt = `${expLessHeader}.${expLessPayload}.${expLessSig}`;
    const expLessRes = await api.v1.core.auth.me.get({
      headers: { authorization: `Bearer ${expLessJwt}` },
    });
    expect(expLessRes.status).toBe(401);

    // Scoped API keys must NEVER mutate or delete the user's account
    const patchUserViaKey = await api.v1.core.users({ id: u1.user.id }).patch(
      { name: 'Hijacked' },
      { headers: { 'x-api-key': rawKey } }
    );
    expect(patchUserViaKey.status).toBe(403);

    const deleteUserViaKey = await api.v1.core.users({ id: u1.user.id }).delete(undefined, {
      headers: { 'x-api-key': rawKey },
    });
    expect(deleteUserViaKey.status).toBe(403);

    const revokeRes = await api.v1.core.auth['api-keys']({ id: keyId }).delete(undefined, {
      headers: { authorization: `Bearer ${u1.access_token}` },
    });
    expect(revokeRes.status).toBe(204);

    const meAfterRevoke = await api.v1.core.auth.me.get({
      headers: { 'x-api-key': rawKey },
    });
    expect(meAfterRevoke.status).toBe(401);

    // Seed 23 more users (total = 25) and verify admin list executes exactly 1 query with window COUNT(*) OVER()
    const now = new Date().toISOString();
    for (let i = 0; i < 23; i++) {
      const id = randomUUID();
      db.users.set(id, {
        id,
        email: `seed-${i}@example.com`,
        name: `Seed ${i}`,
        password_hash: 'hash',
        role: 'user',
        is_active: true,
        created_at: now,
        updated_at: now,
      });
    }

    db.users.get(u1.user.id)!.role = 'admin';
    const adminLogin = await api.v1.core.auth.login.post({
      email: 'u1@example.com',
      password: 'StrongPassword123!',
    });

    // Core and media authorize admins by the top-level role claim. Hasura gets only its `user`
    // role, never its built-in `admin` superuser role, which would skip permissions and the
    // allow-list.
    const adminClaims = decodeJwtPayload(adminLogin.data!.access_token);
    expect(adminClaims['role']).toBe('admin');
    expect(adminClaims['https://hasura.io/jwt/claims']).toEqual({
      'x-hasura-default-role': 'user',
      'x-hasura-allowed-roles': ['user'],
      'x-hasura-user-id': u1.user.id,
    });

    // Even an admin's API key cannot access JWT-only admin endpoints
    const adminKeyCreate = await api.v1.core.auth['api-keys'].post(
      { name: 'admin-scoped', scopes: ['read'] },
      { headers: { authorization: `Bearer ${adminLogin.data!.access_token}` } }
    );
    expect(adminKeyCreate.status).toBe(201);
    const adminViaApiKey = await api.v1.core.users.get({
      headers: { 'x-api-key': adminKeyCreate.data!.api_key },
    });
    expect(adminViaApiKey.status).toBe(403);

    db.resetQueryCount();
    const adminList = await api.v1.core.users.get({
      query: { limit: 10, offset: 0 },
      headers: { authorization: `Bearer ${adminLogin.data!.access_token}` },
    });
    expect(adminList.status).toBe(200);
    expect(adminList.data?.users).toHaveLength(10);
    expect(adminList.data?.total).toBe(25);
    expect(db.getQueryCount()).toBe(1);
  });

  test('blocks Trojan Source bidi controls and neutralizes CWE-117 log injection via @resq-systems/security', async () => {
    const db = createInMemoryDb();
    const app = buildApp({ config: testConfig, db });
    const api = treaty(app);

    // Trojan Source RLO character U+202E must be rejected with 400
    const bidiReg = await api.v1.core.auth.register.post({
      email: 'bidi@example.com',
      name: 'Alice\u202EAdmin',
      password: 'StrongPassword123!',
    });
    expect(bidiReg.status).toBe(400);

    // ANSI escape log injection in X-Request-ID must be neutralized by encodeLogValue
    const res = await app.handle(
      new Request('http://localhost/v1/core/health', {
        headers: { 'x-request-id': 'req-123\u001b[31mFAKE' },
      })
    );
    expect(res.status).toBe(200);
    const echoedId = res.headers.get('x-request-id') ?? '';
    expect(echoedId).not.toContain('\u001b');
    expect(echoedId).toContain('req-123');

    // Short-circuited 401/400 responses on /auth/* must STILL receive security headers + Cache-Control: no-store
    const unauthMe = await app.handle(new Request('http://localhost/v1/core/auth/me'));
    expect(unauthMe.status).toBe(401);
    expect(unauthMe.headers.get('cache-control')).toBe('no-store');
    expect(unauthMe.headers.get('x-content-type-options')).toBe('nosniff');
    expect(unauthMe.headers.get('content-security-policy')).toContain("default-src 'self'");

    // Oversized refresh_token (> 256 chars) must be rejected with 400 AND carry Cache-Control: no-store
    const hugeRefresh = await app.handle(
      new Request('http://localhost/v1/core/auth/refresh', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ refresh_token: 'x'.repeat(512) }),
      })
    );
    expect(hugeRefresh.status).toBe(400);
    expect(hugeRefresh.headers.get('cache-control')).toBe('no-store');
    expect(hugeRefresh.headers.get('x-content-type-options')).toBe('nosniff');
  });
});
