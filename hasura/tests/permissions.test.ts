/*
 * Copyright 2026 Mike Odnis
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */

/**
 * @file Checks the links API on a running Hasura with this repo's migrations and metadata applied:
 * what anonymous callers can resolve, which accounts may publish or repoint a link, the database
 * rules on target URLs, slugs and field sizes (and how they treat rows stored before them), and the
 * per-account link quota.
 *
 * hasura/tests/run.sh starts two engines on one database. HASURA_URL is the image as built, with
 * the allow-list on, and is driven with the exact operations from metadata/query_collections.yaml.
 * HASURA_OPEN_URL has the allow-list off, to show what the row and column permissions allow on
 * their own if a deployment ever turns it off.
 *
 * Every account is created here or in legacy-rows.sql, and every token is signed here with the key
 * generated for the run.
 */

import { beforeAll, describe, expect, test } from 'bun:test';
import { createHmac, randomUUID } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

function requireEnv(name: string): string {
  const value = process.env[name];
  if (!value) {
    throw new Error(`${name} is not set. Start Hasura with hasura/tests/run.sh.`);
  }
  return value;
}

const HASURA_URL = requireEnv('HASURA_URL').replace(/\/+$/, '');
const HASURA_OPEN_URL = requireEnv('HASURA_OPEN_URL').replace(/\/+$/, '');
const ADMIN_SECRET = requireEnv('HASURA_ADMIN_SECRET');
const JWT_KEY = requireEnv('HASURA_JWT_KEY');

interface QueryCollection {
  name: string;
  definition: { queries: { name: string; query: string }[] };
}

const COLLECTIONS = Bun.YAML.parse(
  readFileSync(join(import.meta.dir, '..', 'metadata', 'query_collections.yaml'), 'utf8'),
) as QueryCollection[];
const OPERATIONS = new Map(
  COLLECTIONS.flatMap((collection) => collection.definition.queries).map((q) => [q.name, q.query]),
);

/** An operation exactly as the allow-list stores it, which is what clients send. */
function operation(name: string): string {
  const query = OPERATIONS.get(name);
  if (!query) throw new Error(`${name} is not in metadata/query_collections.yaml`);
  return query;
}

interface GraphQLError {
  message: string;
  extensions?: { code?: string };
}

interface GraphQLResponse {
  data?: Record<string, unknown> | null;
  errors?: GraphQLError[];
}

async function graphql(
  base: string,
  query: string,
  variables: Record<string, unknown> = {},
  headers: Record<string, string> = {},
): Promise<GraphQLResponse> {
  const response = await fetch(`${base}/v1/graphql`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...headers },
    body: JSON.stringify({ query, variables }),
  });
  return (await response.json()) as GraphQLResponse;
}

function errorCodes(response: GraphQLResponse): (string | undefined)[] {
  return (response.errors ?? []).map((error) => error.extensions?.code);
}

/** The response is an error with this code and carries no data. */
function expectRefused(label: string, response: GraphQLResponse, code: string): void {
  expect([label, errorCodes(response)]).toEqual([label, [code]]);
  expect([label, response.data ?? null]).toEqual([label, null]);
}

/**
 * Postgres refused the write. The field-rule and quota triggers raise check_violation, which Hasura
 * reports as a permission-error whose message carries the database's own text.
 */
function expectCheckViolation(label: string, response: GraphQLResponse, text: string): void {
  expect([label, errorCodes(response)]).toEqual([label, ['permission-error']]);
  expect([label, response.errors?.[0]?.message]).toEqual([label, expect.stringContaining(text)]);
}

/** Hasura's own permission check refused the write before the database had a say. */
const PERMISSION_CHECK_FAILED = 'check constraint of an insert/update permission has failed';

interface SqlResult {
  ok: boolean;
  body: { result_type?: string; result?: string[][]; error?: string; internal?: unknown };
}

/** Runs SQL through Hasura's run_sql as the admin, in one transaction. */
async function sql(statement: string): Promise<SqlResult> {
  const response = await fetch(`${HASURA_URL}/v2/query`, {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', 'X-Hasura-Admin-Secret': ADMIN_SECRET },
    body: JSON.stringify({ type: 'run_sql', args: { source: 'default', sql: statement } }),
  });
  return { ok: response.ok, body: (await response.json()) as SqlResult['body'] };
}

async function sqlRows(statement: string): Promise<string[][]> {
  const result = await sql(statement);
  if (!result.ok) throw new Error(`run_sql failed: ${JSON.stringify(result.body)}`);
  return (result.body.result ?? []).slice(1);
}

function base64url(value: string): string {
  return Buffer.from(value).toString('base64url');
}

/** A short-lived HS256 access token with the same Hasura claims core issues to a `user`. */
function bearer(userId: string): Record<string, string> {
  const now = Math.floor(Date.now() / 1000);
  const header = base64url(JSON.stringify({ alg: 'HS256', typ: 'JWT' }));
  const payload = base64url(
    JSON.stringify({
      sub: userId,
      iat: now,
      exp: now + 600,
      'https://hasura.io/jwt/claims': {
        'x-hasura-default-role': 'user',
        'x-hasura-allowed-roles': ['user'],
        'x-hasura-user-id': userId,
      },
    }),
  );
  const signature = createHmac('sha256', JWT_KEY).update(`${header}.${payload}`).digest('base64url');
  return { Authorization: `Bearer ${header}.${payload}.${signature}` };
}

const RUN = randomUUID().slice(0, 8);
const slug = (name: string) => `${name}-${RUN}`;

const ADMIN = randomUUID();
const MEMBER = randomUUID();
const DORMANT_ADMIN = randomUUID();
const QUOTA_ADMIN = randomUUID();
const DEFAULT_QUOTA_ADMIN = randomUUID();

let legacyLinkId = '';
let spareLegacyLinkId = '';

async function linkCount(slugValue: string): Promise<number> {
  const [row] = await sqlRows(`SELECT count(*) FROM links.links WHERE slug = '${slugValue}'`);
  return Number(row?.[0]);
}

beforeAll(async () => {
  const users = [
    [ADMIN, 'admin', true],
    [MEMBER, 'user', true],
    [DORMANT_ADMIN, 'admin', false],
    [QUOTA_ADMIN, 'admin', true],
    [DEFAULT_QUOTA_ADMIN, 'admin', true],
  ] as const;
  const userRows = users
    .map(([id, role, active]) => `('${id}', '${role}-${id}@example.test', '${role}', 'unused', '${role}', ${active})`)
    .join(',\n');
  await sqlRows(`
    INSERT INTO core.users (id, email, name, password_hash, role, is_active) VALUES ${userRows};
    INSERT INTO links.links (user_id, slug, target_url, title, description, is_active) VALUES
      ('${ADMIN}', '${slug('home')}', 'https://example.test/home', 'Home', 'Landing page', true),
      ('${ADMIN}', '${slug('second')}', 'https://example.test/second', 'Second', NULL, true),
      ('${ADMIN}', '${slug('retired')}', 'https://example.test/retired', 'Retired', NULL, false),
      ('${MEMBER}', '${slug('legacy')}', 'https://example.test/legacy', 'Legacy', NULL, true),
      ('${MEMBER}', '${slug('legacy-spare')}', 'https://example.test/spare', 'Spare', NULL, true);
  `);
  const ids = await sqlRows(
    `SELECT slug, id FROM links.links WHERE slug IN ('${slug('legacy')}', '${slug('legacy-spare')}')`,
  );
  const bySlug = new Map(ids.map(([s, id]) => [s, id ?? '']));
  legacyLinkId = bySlug.get(slug('legacy')) ?? '';
  spareLegacyLinkId = bySlug.get(slug('legacy-spare')) ?? '';
});

describe('deployment', () => {
  test('the migrations and metadata applied cleanly', async () => {
    const response = await fetch(`${HASURA_URL}/v1/metadata`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Hasura-Admin-Secret': ADMIN_SECRET },
      body: JSON.stringify({ type: 'get_inconsistent_metadata', args: {} }),
    });
    expect(await response.json()).toMatchObject({ is_consistent: true, inconsistent_objects: [] });

    // The field rules are a trigger on the checked columns, not CHECK constraints, which Postgres
    // would apply to every update of an older row.
    const constraints = await sqlRows(
      `SELECT conname FROM pg_constraint WHERE conrelid = 'links.links'::regclass AND contype = 'c'`,
    );
    expect(constraints).toEqual([]);
    const triggers = await sqlRows(
      `SELECT tgname, pg_get_triggerdef(oid) FROM pg_trigger
       WHERE tgrelid = 'links.links'::regclass AND NOT tgisinternal ORDER BY tgname`,
    );
    expect(triggers).toEqual([
      [
        'enforce_link_quota',
        'CREATE TRIGGER enforce_link_quota BEFORE INSERT OR UPDATE OF user_id ON links.links FOR EACH ROW EXECUTE FUNCTION links.enforce_link_quota()',
      ],
      [
        'update_links_updated_at',
        'CREATE TRIGGER update_links_updated_at BEFORE UPDATE ON links.links FOR EACH ROW EXECUTE FUNCTION update_updated_at_column()',
      ],
      [
        'validate_link_fields',
        'CREATE TRIGGER validate_link_fields BEFORE INSERT OR UPDATE OF target_url, slug, description, metadata ON links.links FOR EACH ROW EXECUTE FUNCTION links.validate_link_fields()',
      ],
    ]);
  });

  test('links stored before the migration, which break its rules, are kept as they were', async () => {
    const rows = await sqlRows(
      `SELECT slug, target_url, coalesce(char_length(description), 0)::text, octet_length(metadata::text)::text
       FROM links.links WHERE slug LIKE 'legacy.%' ORDER BY slug`,
    );
    expect(rows).toEqual([
      ['legacy.mailto', 'mailto:owner@example.test', '2500', expect.any(String)],
      ['legacy.phone', 'tel:+15550100', '0', '2'],
    ]);
    expect(Number(rows[0]?.[3])).toBeGreaterThan(4096);
  });
});

describe('anonymous callers (allow-list on)', () => {
  test('GetLinkBySlug resolves an active link to the fields the redirect needs', async () => {
    const response = await graphql(HASURA_URL, operation('GetLinkBySlug'), { slug: slug('home') });
    expect(response.errors).toBeUndefined();
    const links = response.data?.['links_links'] as Record<string, unknown>[];
    expect(links).toHaveLength(1);
    expect(Object.keys(links[0] ?? {}).sort()).toEqual(['description', 'id', 'slug', 'target_url', 'title']);
    expect(links[0]).toMatchObject({
      slug: slug('home'),
      target_url: 'https://example.test/home',
      title: 'Home',
      description: 'Landing page',
    });
  });

  test('GetLinkBySlug does not resolve an inactive link or a partial slug', async () => {
    for (const value of [slug('retired'), 'home', `${slug('home')}%`, '%']) {
      const response = await graphql(HASURA_URL, operation('GetLinkBySlug'), { slug: value });
      expect([value, response.errors, response.data?.['links_links']]).toEqual([value, undefined, []]);
    }
  });

  test('nothing outside the allow-list runs', async () => {
    for (const query of [
      '{ links_links { slug target_url } }',
      '{ links_links(where: {slug: {_like: "%"}}) { slug target_url } }',
      '{ __schema { queryType { name } } }',
    ]) {
      expectRefused(query, await graphql(HASURA_URL, query), 'validation-failed');
    }
  });

  test('the allow-listed owner operations reveal nothing to anonymous callers', async () => {
    expectRefused('ListUserLinks', await graphql(HASURA_URL, operation('ListUserLinks')), 'validation-failed');
    expectRefused(
      'GetLinkAnalytics',
      await graphql(HASURA_URL, operation('GetLinkAnalytics'), { link_id: legacyLinkId }),
      'validation-failed',
    );
    expectRefused(
      'CreateLink',
      await graphql(HASURA_URL, operation('CreateLink'), {
        slug: slug('anon'),
        target_url: 'https://example.test/anon',
      }),
      'validation-failed',
    );
    expect(await linkCount(slug('anon'))).toBe(0);
  });
});

describe('who may publish (allow-list on)', () => {
  test('a regular account cannot publish a link', async () => {
    const response = await graphql(
      HASURA_URL,
      operation('CreateLink'),
      { slug: slug('member-new'), target_url: 'https://example.test/member' },
      bearer(MEMBER),
    );
    expectRefused('member CreateLink', response, 'permission-error');
    expect(response.errors?.[0]?.message).toBe(PERMISSION_CHECK_FAILED);
    expect(await linkCount(slug('member-new'))).toBe(0);
  });

  test('a deactivated trusted account cannot publish a link', async () => {
    const response = await graphql(
      HASURA_URL,
      operation('CreateLink'),
      { slug: slug('dormant-new'), target_url: 'https://example.test/dormant' },
      bearer(DORMANT_ADMIN),
    );
    expectRefused('dormant CreateLink', response, 'permission-error');
    expect(response.errors?.[0]?.message).toBe(PERMISSION_CHECK_FAILED);
    expect(await linkCount(slug('dormant-new'))).toBe(0);
  });

  test('a regular account cannot repoint its own older link, but can still list and delete it', async () => {
    const update = await graphql(
      HASURA_URL,
      operation('UpdateLink'),
      { id: legacyLinkId, target_url: 'https://example.test/elsewhere' },
      bearer(MEMBER),
    );
    expect(update.errors).toBeUndefined();
    expect(update.data?.['update_links_links_by_pk']).toBeNull();
    const [row] = await sqlRows(`SELECT target_url FROM links.links WHERE id = '${legacyLinkId}'`);
    expect(row).toEqual(['https://example.test/legacy']);

    const list = await graphql(HASURA_URL, operation('ListUserLinks'), {}, bearer(MEMBER));
    expect(list.errors).toBeUndefined();
    const slugs = (list.data?.['links_links'] as { slug: string }[]).map((link) => link.slug).sort();
    expect(slugs).toEqual([slug('legacy'), slug('legacy-spare')]);

    const remove = await graphql(HASURA_URL, operation('DeleteLink'), { id: spareLegacyLinkId }, bearer(MEMBER));
    expect(remove.errors).toBeUndefined();
    expect(remove.data?.['delete_links_links_by_pk']).toEqual({ id: spareLegacyLinkId });
  });

  test('a trusted account publishes, lists, repoints and reads analytics with the allow-listed operations', async () => {
    const created = await graphql(
      HASURA_URL,
      operation('CreateLink'),
      { slug: slug('fresh'), target_url: 'https://example.test/fresh', title: 'Fresh' },
      bearer(ADMIN),
    );
    expect(created.errors).toBeUndefined();
    const link = created.data?.['insert_links_links_one'] as { id: string; slug: string };
    expect(link.slug).toBe(slug('fresh'));

    const list = await graphql(HASURA_URL, operation('ListUserLinks'), {}, bearer(ADMIN));
    expect(list.errors).toBeUndefined();
    const slugs = (list.data?.['links_links'] as { slug: string }[]).map((l) => l.slug);
    expect(slugs).toContain(slug('fresh'));
    expect(slugs).not.toContain(slug('legacy'));

    const updated = await graphql(
      HASURA_URL,
      operation('UpdateLink'),
      { id: link.id, target_url: 'https://example.test/fresher', is_active: true },
      bearer(ADMIN),
    );
    expect(updated.errors).toBeUndefined();
    expect(updated.data?.['update_links_links_by_pk']).toMatchObject({ target_url: 'https://example.test/fresher' });

    const analytics = await graphql(HASURA_URL, operation('GetLinkAnalytics'), { link_id: link.id }, bearer(ADMIN));
    expect(analytics.errors).toBeUndefined();
    expect(analytics.data?.['links_clicks_aggregate']).toEqual({ aggregate: { count: 0 } });

    const resolved = await graphql(HASURA_URL, operation('GetLinkBySlug'), { slug: slug('fresh') });
    expect((resolved.data?.['links_links'] as { target_url: string }[])[0]?.target_url).toBe(
      'https://example.test/fresher',
    );
  });
});

describe('database checks on links', () => {
  async function create(slugValue: string, targetUrl: string, extra: Record<string, unknown> = {}) {
    return graphql(
      HASURA_URL,
      operation('CreateLink'),
      { slug: slugValue, target_url: targetUrl, ...extra },
      bearer(ADMIN),
    );
  }

  test('only absolute http and https targets are stored', async () => {
    const refused = [
      'javascript:alert(1)',
      'JAVASCRIPT:alert(1)',
      'data:text/html,<p>hi</p>',
      'file:///etc/passwd',
      'ftp://example.test/file',
      'mailto:someone@example.test',
      '//example.test/no-scheme',
      'example.test/no-scheme',
      'https://',
      'https:///example.test',
      'https://user:pass@example.test/',
      'https://example.test@evil.example/',
      'https://exa mple.test/',
      'https://example.test/a b',
      'https://example.test/line\nbreak',
      ' https://example.test/',
      `https://example.test/${'a'.repeat(2048)}`,
    ];
    for (const [index, target] of refused.entries()) {
      const response = await create(slug(`bad-url-${index}`), target);
      expectCheckViolation(target, response, 'links_target_url_http');
    }

    const accepted = [
      'https://example.test',
      'http://example.test:8080/path?q=1&r=2#frag',
      'HTTPS://Example.Test/Mixed/Case',
      'https://[2001:db8::1]/v6',
      `https://example.test/${'a'.repeat(2000)}`,
    ];
    for (const [index, target] of accepted.entries()) {
      const response = await create(slug(`good-url-${index}`), target);
      expect([target, response.errors]).toEqual([target, undefined]);
    }
  });

  test('UpdateLink cannot repoint a link to a refused target', async () => {
    const created = await create(slug('repoint'), 'https://example.test/repoint');
    const id = (created.data?.['insert_links_links_one'] as { id: string }).id;
    const response = await graphql(
      HASURA_URL,
      operation('UpdateLink'),
      { id, target_url: 'javascript:alert(1)' },
      bearer(ADMIN),
    );
    expectCheckViolation('UpdateLink', response, 'links_target_url_http');
    const [row] = await sqlRows(`SELECT target_url FROM links.links WHERE id = '${id}'`);
    expect(row).toEqual(['https://example.test/repoint']);
  });

  test('slugs are 1 to 64 letters, digits, - and _, starting with a letter or digit', async () => {
    for (const bad of ['', 'has space', '-leading', '_leading', 'dot.ted', 'sl/ash', '../up', 'emoji-\u{1F600}', 'a'.repeat(65)]) {
      const response = await create(bad, 'https://example.test/slug');
      expectCheckViolation(bad, response, 'links_slug_format');
    }
    for (const good of [`A_b-9${RUN}`, `9${RUN}`, `${RUN}${'x'.repeat(56)}`]) {
      const response = await create(good, 'https://example.test/slug');
      expect([good, response.errors]).toEqual([good, undefined]);
    }
  });

  test('descriptions are at most 2000 characters', async () => {
    const tooLong = await create(slug('long-description'), 'https://example.test/d', {
      description: 'd'.repeat(2001),
    });
    expectCheckViolation('description', tooLong, 'links_field_sizes');
    const longest = await create(slug('max-description'), 'https://example.test/d', {
      description: 'd'.repeat(2000),
    });
    expect(longest.errors).toBeUndefined();
  });

  test('metadata is at most 4 KiB', async () => {
    const big = JSON.stringify({ note: 'm'.repeat(5000) }).replaceAll("'", "''");
    const result = await sql(
      `INSERT INTO links.links (user_id, slug, target_url, metadata)
       VALUES ('${ADMIN}', '${slug('big-metadata')}', 'https://example.test/m', '${big}'::jsonb)`,
    );
    expect(result.ok).toBe(false);
    expect(JSON.stringify(result.body)).toContain('links_field_sizes');
  });

  test('metadata that is equal as JSON but longer as stored text is still checked', async () => {
    const created = await sql(
      `INSERT INTO links.links (user_id, slug, target_url, metadata)
       VALUES ('${ADMIN}', '${slug('numeric-metadata')}', 'https://example.test/n', '{"n": 0}'::jsonb)`,
    );
    expect([created.ok, created.body.error]).toEqual([true, undefined]);
    const longer = `{"n": 0.${'0'.repeat(5000)}}`;
    const [equal] = await sqlRows(`SELECT ('{"n": 0}'::jsonb = '${longer}'::jsonb)::text`);
    expect(equal).toEqual(['true']);

    const result = await sql(
      `UPDATE links.links SET metadata = '${longer}'::jsonb WHERE slug = '${slug('numeric-metadata')}'`,
    );
    expect(result.ok).toBe(false);
    expect(JSON.stringify(result.body)).toContain('links_field_sizes');
    const [row] = await sqlRows(
      `SELECT metadata::text FROM links.links WHERE slug = '${slug('numeric-metadata')}'`,
    );
    expect(row).toEqual(['{"n": 0}']);
  });
});

describe('links stored before the field rules (legacy-rows.sql)', () => {
  let owner = '';
  let mailtoId = '';
  let phoneId = '';

  beforeAll(async () => {
    const [ownerRow] = await sqlRows(`SELECT id FROM core.users WHERE email = 'legacy-owner@example.test'`);
    owner = ownerRow?.[0] ?? '';
    const ids = new Map(
      (await sqlRows(`SELECT slug, id FROM links.links WHERE slug LIKE 'legacy.%'`)).map(([s, id]) => [s, id ?? '']),
    );
    mailtoId = ids.get('legacy.mailto') ?? '';
    phoneId = ids.get('legacy.phone') ?? '';
    expect([owner, mailtoId, phoneId].every(Boolean)).toBe(true);
  });

  async function stored(id: string): Promise<string[] | undefined> {
    const [row] = await sqlRows(
      `SELECT slug, target_url, title, is_active::text, clicks::text,
              char_length(description)::text, md5(metadata::text)
       FROM links.links WHERE id = '${id}'`,
    );
    return row;
  }

  test('recording a click still bumps the counter', async () => {
    const before = await stored(mailtoId);
    for (let n = 0; n < 2; n++) {
      const result = await sql(
        `INSERT INTO links.clicks (link_id, referer, country) VALUES ('${mailtoId}', 'https://example.test/', 'US')`,
      );
      expect([n, result.ok, result.body.error]).toEqual([n, true, undefined]);
    }
    const after = await stored(mailtoId);
    expect(Number(after?.[4])).toBe(Number(before?.[4]) + 2);
    expect(after?.slice(0, 4)).toEqual(before?.slice(0, 4));
    expect(after?.slice(5)).toEqual(before?.slice(5));

    const analytics = await graphql(HASURA_URL, operation('GetLinkAnalytics'), { link_id: mailtoId }, bearer(owner));
    expect(analytics.errors).toBeUndefined();
    expect(analytics.data?.['links_clicks_aggregate']).toEqual({ aggregate: { count: 2 } });
  });

  // UpdateLink sets every field it names, and Hasura reads an omitted variable as null (which
  // target_url refuses), so clients send the stored values of the fields they leave alone.
  const MAILTO_STORED = {
    target_url: 'mailto:owner@example.test',
    title: 'Old mail link',
    description: 'd'.repeat(2500),
    is_active: true,
  };

  test('UpdateLink can rename or switch off the link while its checked fields stay as stored', async () => {
    const before = await stored(mailtoId);
    const off = await graphql(
      HASURA_URL,
      operation('UpdateLink'),
      { id: mailtoId, ...MAILTO_STORED, title: 'Old mail link (off)', is_active: false },
      bearer(owner),
    );
    expect(off.errors).toBeUndefined();
    expect(off.data?.['update_links_links_by_pk']).toMatchObject({
      slug: 'legacy.mailto',
      target_url: 'mailto:owner@example.test',
      title: 'Old mail link (off)',
      is_active: false,
    });
    expect((await stored(mailtoId))?.slice(2, 4)).toEqual(['Old mail link (off)', 'false']);

    const on = await graphql(HASURA_URL, operation('UpdateLink'), { id: mailtoId, ...MAILTO_STORED }, bearer(owner));
    expect(on.errors).toBeUndefined();
    expect(await stored(mailtoId)).toEqual(before);

    const touched = await sql(`UPDATE links.links SET clicks = clicks + 10, title = title WHERE id = '${mailtoId}'`);
    expect([touched.ok, touched.body.error]).toEqual([true, undefined]);

    // Writing back the stored values of the checked fields changes nothing, so it is accepted.
    const rewritten = await sql(
      `UPDATE links.links SET target_url = target_url, slug = slug, description = description,
              metadata = metadata
       WHERE id = '${mailtoId}'`,
    );
    expect([rewritten.ok, rewritten.body.error]).toEqual([true, undefined]);
  });

  test('UpdateLink cannot change target_url or description to a refused value', async () => {
    const before = await stored(mailtoId);
    const cases: [string, Record<string, unknown>, string][] = [
      ['javascript target_url', { target_url: 'javascript:alert(1)' }, 'links_target_url_http'],
      ['another mailto target_url', { target_url: 'mailto:someone-else@example.test' }, 'links_target_url_http'],
      ['longer description', { description: 'e'.repeat(2001) }, 'links_field_sizes'],
    ];
    for (const [label, change, rule] of cases) {
      const response = await graphql(
        HASURA_URL,
        operation('UpdateLink'),
        { id: mailtoId, ...MAILTO_STORED, ...change },
        bearer(owner),
      );
      expectCheckViolation(label, response, rule);
    }
    expect(await stored(mailtoId)).toEqual(before);
  });

  test('slug and metadata changes to refused values are refused, on older and current rows alike', async () => {
    const [current] = await sqlRows(`SELECT id FROM links.links WHERE slug = '${slug('home')}'`);
    const cases: [string, string, string][] = [
      [mailtoId, `slug = 'legacy.mailto.v2'`, 'links_slug_format'],
      [mailtoId, `metadata = jsonb_build_object('note', repeat('n', 5000))`, 'links_field_sizes'],
      [current?.[0] ?? '', `slug = 'has space'`, 'links_slug_format'],
      [current?.[0] ?? '', `target_url = 'mailto:owner@example.test'`, 'links_target_url_http'],
    ];
    for (const [id, assignment, rule] of cases) {
      const result = await sql(`UPDATE links.links SET ${assignment} WHERE id = '${id}'`);
      expect([assignment, result.ok]).toEqual([assignment, false]);
      expect([assignment, JSON.stringify(result.body)]).toEqual([assignment, expect.stringContaining(rule)]);
    }
    const [home] = await sqlRows(`SELECT slug, target_url FROM links.links WHERE id = '${current?.[0]}'`);
    expect(home).toEqual([slug('home'), 'https://example.test/home']);
  });

  test('a link shaped like the older rows cannot be inserted now', async () => {
    const cases: [string, string, string][] = [
      ['legacy.copy', 'https://example.test/copy', 'links_slug_format'],
      [slug('mailto-copy'), 'mailto:owner@example.test', 'links_target_url_http'],
    ];
    for (const [slugValue, target, rule] of cases) {
      const result = await sql(
        `INSERT INTO links.links (user_id, slug, target_url) VALUES ('${owner}', '${slugValue}', '${target}')`,
      );
      expect([slugValue, result.ok]).toEqual([slugValue, false]);
      expect([slugValue, JSON.stringify(result.body)]).toEqual([slugValue, expect.stringContaining(rule)]);
      expect(await linkCount(slugValue)).toBe(0);
    }
  });

  test('repairing one field is accepted while the other older field stays as it was', async () => {
    const repaired = await graphql(
      HASURA_URL,
      operation('UpdateLink'),
      { id: phoneId, target_url: 'https://example.test/call', title: 'Old phone link', description: null, is_active: true },
      bearer(owner),
    );
    expect(repaired.errors).toBeUndefined();
    expect(repaired.data?.['update_links_links_by_pk']).toMatchObject({
      slug: 'legacy.phone',
      target_url: 'https://example.test/call',
    });
  });
});

describe('per-account link quota', () => {
  test('an account cannot own more links than links.max_links_per_user', async () => {
    const insert = (n: number) =>
      `INSERT INTO links.links (user_id, slug, target_url) VALUES ('${QUOTA_ADMIN}', '${slug(`quota-${n}`)}', 'https://example.test/q');`;

    const refused = await sql(`SELECT set_config('links.max_links_per_user', '2', true); ${insert(1)} ${insert(2)} ${insert(3)}`);
    expect(refused.ok).toBe(false);
    expect(JSON.stringify(refused.body)).toContain('link quota reached (2 links per account)');
    expect(await sqlRows(`SELECT count(*) FROM links.links WHERE user_id = '${QUOTA_ADMIN}'`)).toEqual([['0']]);

    const allowed = await sql(`SELECT set_config('links.max_links_per_user', '3', true); ${insert(1)} ${insert(2)} ${insert(3)}`);
    expect(allowed.ok).toBe(true);
  });

  test('moving a link to an account that is at its quota is refused', async () => {
    const result = await sql(
      `SELECT set_config('links.max_links_per_user', '3', true);
       UPDATE links.links SET user_id = '${QUOTA_ADMIN}' WHERE slug = '${slug('second')}';`,
    );
    expect(result.ok).toBe(false);
    expect(JSON.stringify(result.body)).toContain('link quota reached (3 links per account)');
  });

  test('the default quota is 1000 links per account', async () => {
    const fill = await sql(
      `INSERT INTO links.links (user_id, slug, target_url)
       SELECT '${DEFAULT_QUOTA_ADMIN}', 'fill-${RUN}-' || n, 'https://example.test/' || n
       FROM generate_series(1, 1000) AS n`,
    );
    expect(fill.ok).toBe(true);
    const response = await graphql(
      HASURA_URL,
      operation('CreateLink'),
      { slug: slug('one-too-many'), target_url: 'https://example.test/over' },
      bearer(DEFAULT_QUOTA_ADMIN),
    );
    expectCheckViolation('CreateLink over quota', response, 'link quota reached (1000 links per account)');
  });
});

describe('row and column permissions on their own (allow-list off)', () => {
  test('an anonymous query returns at most one link, however it is written', async () => {
    const [row] = await sqlRows('SELECT count(*) FROM links.links WHERE is_active');
    expect(Number(row?.[0])).toBeGreaterThan(1);
    for (const query of [
      '{ links_links { slug } }',
      '{ links_links(limit: 50, order_by: {slug: asc}) { slug } }',
      '{ links_links(offset: 1) { slug } }',
    ]) {
      const response = await graphql(HASURA_OPEN_URL, query);
      expect([query, response.errors]).toEqual([query, undefined]);
      expect((response.data?.['links_links'] as unknown[]).length).toBeLessThanOrEqual(1);
    }
  });

  test('anonymous callers get no aggregate, by-pk, owner, click or user fields', async () => {
    for (const query of [
      '{ links_links_aggregate { aggregate { count } } }',
      `{ links_links_by_pk(id: "${legacyLinkId}") { slug } }`,
      '{ links_links { created_at } }',
      '{ links_links { user_id } }',
      '{ links_links { user { email } } }',
      '{ links_links { clicks } }',
      '{ links_clicks { id } }',
      '{ core_users { email } }',
    ]) {
      expectRefused(query, await graphql(HASURA_OPEN_URL, query), 'validation-failed');
    }
  });

  test('the anonymous schema has one links root field and no subscriptions on links', async () => {
    const response = await graphql(
      HASURA_OPEN_URL,
      '{ __schema { queryType { fields { name } } subscriptionType { fields { name } } } }',
    );
    expect(response.errors).toBeUndefined();
    const schema = response.data?.['__schema'] as {
      queryType: { fields: { name: string }[] };
      subscriptionType: { fields: { name: string }[] } | null;
    };
    const linkFields = (fields: { name: string }[] = []) =>
      fields.map((field) => field.name).filter((name) => name.startsWith('links_'));
    expect(linkFields(schema.queryType.fields)).toEqual(['links_links']);
    expect(linkFields(schema.subscriptionType?.fields)).toEqual([]);
  });

  test('a regular account sees only its own links and cannot publish one', async () => {
    const list = await graphql(HASURA_OPEN_URL, '{ links_links { slug } }', {}, bearer(MEMBER));
    expect(list.errors).toBeUndefined();
    expect((list.data?.['links_links'] as { slug: string }[]).map((l) => l.slug)).toEqual([slug('legacy')]);

    const insert = await graphql(
      HASURA_OPEN_URL,
      'mutation { insert_links_links_one(object: {slug: "open-member", target_url: "https://example.test/o"}) { id } }',
      {},
      bearer(MEMBER),
    );
    expectRefused('member insert', insert, 'permission-error');
    expect(insert.errors?.[0]?.message).toBe(PERMISSION_CHECK_FAILED);
  });
});
