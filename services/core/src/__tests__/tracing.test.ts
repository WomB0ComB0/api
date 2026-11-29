import { afterAll, beforeAll, describe, expect, test } from 'bun:test';
import { opentelemetry, shouldStartNodeSDK } from '@elysiajs/opentelemetry';
import { context, propagation, type ProxyTracerProvider, SpanKind, trace } from '@opentelemetry/api';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import {
  BatchSpanProcessor,
  InMemorySpanExporter,
  type ReadableSpan,
  SimpleSpanProcessor,
  type SpanExporter,
} from '@opentelemetry/sdk-trace';
import { Elysia } from 'elysia';
import { buildApp } from '../app.js';
import { loadConfig } from '../config.js';
import type { Database } from '../db.js';
import { RedactingSpanExporter } from '../telemetry/redacting-exporter.js';
import { createInMemoryDb } from './support/inMemoryDb.js';

type ExportResult = Parameters<Parameters<SpanExporter['export']>[1]>[0];
type FlushableProvider = { forceFlush(): Promise<void>; shutdown(): Promise<void> };

const EMAIL = 'trace-person@example.com';
const REGISTER_PASSWORD = 'register-password-7f3a91';
const WRONG_PASSWORD = 'wrong-password-2b8e6d';
const INVALID_REGISTER_PASSWORD = 'short-4e7';
const INVALID_LOGIN_PASSWORD = 'invalid-login-password-5d02e1';
const UNPARSABLE_BODY_SECRET = 'unparsable-body-secret-8a1f';
const FAILING_LOOKUP_EMAIL = 'lookup-failure-3c9b@example.com';
const COOKIE_SECRET = 'cookie-session-6e2f0b';
const QUERY_TOKEN = 'query-token-91d4c7';
const BOGUS_BEARER = 'bogus-bearer-token-7d1e40';
const FORWARDED_IP = '198.51.100.73';
const GATEWAY_CLIENT_IP = '198.51.100.74';
const GATEWAY_PROXY_SECRET = 'gateway-proxy-secret-0a5e';
const TRACE_STATE_SECRET = 'tracestate-value-4c81d2';
const BAGGAGE_SECRET = 'baggage-value-93be07';
const PARENT_TRACE_ID = '4bf92f3577b34da6a3ce929d0e0e4736';
const PARENT_SPAN_ID = '00f067aa0ba902b7';

/** Fails any query that mentions `email`, with an error message that echoes the query parameters. */
function withFailingLookup(db: Database, email: string): Database {
  return {
    healthCheck: () => db.healthCheck(),
    close: () => db.close(),
    query: (text, params = []) => {
      if (params.includes(email)) {
        return Promise.reject(new Error(`user lookup failed for ${JSON.stringify(params)}`));
      }
      return db.query(text, params);
    },
  };
}

function isTraceState(value: unknown): value is { serialize(): string } {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as { serialize?: unknown }).serialize === 'function' &&
    typeof (value as { get?: unknown }).get === 'function'
  );
}

/** Every field of a span as an exporter can read it, including inherited ones. */
async function serializeSpan(span: ReadableSpan): Promise<string> {
  await span.resource.waitForAsyncAttributes?.();
  return JSON.stringify(
    {
      name: span.name,
      kind: span.kind,
      spanContext: span.spanContext(),
      parentSpanContext: span.parentSpanContext,
      startTime: span.startTime,
      endTime: span.endTime,
      duration: span.duration,
      ended: span.ended,
      status: span.status,
      attributes: span.attributes,
      events: span.events,
      links: span.links,
      droppedAttributesCount: span.droppedAttributesCount,
      droppedEventsCount: span.droppedEventsCount,
      droppedLinksCount: span.droppedLinksCount,
      resource: { attributes: span.resource.attributes, schemaUrl: span.resource.schemaUrl },
      instrumentationScope: span.instrumentationScope,
    },
    (_key, value: unknown) => {
      if (typeof value === 'bigint') return value.toString();
      // A W3C trace state keeps its entries in a Map, which JSON.stringify would print as {}.
      if (isTraceState(value)) return value.serialize();
      if (value instanceof Uint8Array) return Buffer.from(value).toString('latin1');
      return value;
    }
  );
}

function findRoot(spans: ReadableSpan[], method: string, route: string, status: number): ReadableSpan {
  const root = spans.find(
    (s) =>
      s.kind === SpanKind.SERVER &&
      s.attributes['http.request.method'] === method &&
      s.attributes['http.route'] === route &&
      s.attributes['http.response.status_code'] === status
  );
  if (!root) throw new Error(`no root span for ${method} ${route} -> ${status}`);
  return root;
}

describe('tracing with the redacting exporter (end to end)', () => {
  const config = loadConfig({ NODE_ENV: 'test', JWT_SECRET: 'test-secret-with-at-least-thirty-two-bytes!' });
  const redactedSpans = new InMemorySpanExporter();
  const rawSpans = new InMemorySpanExporter();
  /** Credentials and personal data the client sent in a request (body, header, cookie or query). */
  const sentSecrets: string[] = [
    EMAIL,
    REGISTER_PASSWORD,
    WRONG_PASSWORD,
    INVALID_REGISTER_PASSWORD,
    INVALID_LOGIN_PASSWORD,
    FAILING_LOOKUP_EMAIL,
    COOKIE_SECRET,
    QUERY_TOKEN,
    BOGUS_BEARER,
    FORWARDED_IP,
    GATEWAY_CLIENT_IP,
    GATEWAY_PROXY_SECRET,
    TRACE_STATE_SECRET,
    BAGGAGE_SECRET,
  ];
  /** Every value that must never be exported: the above, a body that fails to parse, and issued tokens. */
  const secrets: string[] = [...sentSecrets, UNPARSABLE_BODY_SECRET];
  let provider: FlushableProvider;
  let redactedText = '';
  let rawText = '';
  let sentRequests = 0;

  beforeAll(async () => {
    if (!shouldStartNodeSDK(trace.getTracerProvider())) {
      throw new Error('a global tracer provider is already registered; this test needs to install its own');
    }

    const app = new Elysia({ name: 'core-runtime' })
      .use(
        opentelemetry({
          serviceName: 'core-service-test',
          spanProcessors: [
            // Same processor type the service gets from `traceExporter` in production.
            new BatchSpanProcessor({ exporter: new RedactingSpanExporter(redactedSpans) }),
            // Unredacted copy, to show what the plugin records without the wrapper.
            new SimpleSpanProcessor({ exporter: rawSpans }),
          ],
          metricReaders: [],
          logRecordProcessors: [],
        })
      )
      .use(buildApp({ config, db: withFailingLookup(createInMemoryDb(), FAILING_LOOKUP_EMAIL) }));
    provider = (trace.getTracerProvider() as ProxyTracerProvider).getDelegate() as unknown as FlushableProvider;

    const send = async (path: string, init: RequestInit = {}) => {
      sentRequests += 1;
      return app.handle(new Request(`http://localhost${path}`, init));
    };
    const postJson = (path: string, body: unknown, headers: Record<string, string> = {}) =>
      send(path, {
        method: 'POST',
        headers: { 'content-type': 'application/json', ...headers },
        body: typeof body === 'string' ? body : JSON.stringify(body),
      });
    const tokensFrom = async (res: Response, expectedStatus: number) => {
      expect(res.status).toBe(expectedStatus);
      const data = (await res.json()) as { access_token: string; refresh_token: string };
      secrets.push(data.access_token, data.refresh_token);
      return data;
    };

    const registered = await tokensFrom(
      await postJson('/v1/core/auth/register', { email: EMAIL, name: 'Trace Person', password: REGISTER_PASSWORD }),
      201
    );
    const loggedIn = await tokensFrom(
      await postJson('/v1/core/auth/login', { email: EMAIL, password: REGISTER_PASSWORD }),
      200
    );
    expect((await postJson('/v1/core/auth/login', { email: EMAIL, password: WRONG_PASSWORD })).status).toBe(401);
    const refreshed = await tokensFrom(
      await postJson('/v1/core/auth/refresh', { refresh_token: loggedIn.refresh_token }),
      200
    );

    const createdKey = await postJson(
      '/v1/core/auth/api-keys',
      { name: 'trace-test', scopes: ['read'] },
      { authorization: `Bearer ${refreshed.access_token}` }
    );
    expect(createdKey.status).toBe(201);
    const apiKey = ((await createdKey.json()) as { api_key: string }).api_key;
    secrets.push(apiKey);
    sentSecrets.push(
      apiKey,
      registered.access_token,
      loggedIn.refresh_token,
      refreshed.access_token,
      refreshed.refresh_token
    );

    // Authorization header, X-API-Key header, cookie, forwarded addresses, an access token in the
    // query, and trace context headers with vendor trace state and baggage.
    const me = await send(`/v1/core/auth/me?access_token=${QUERY_TOKEN}`, {
      headers: {
        traceparent: `00-${PARENT_TRACE_ID}-${PARENT_SPAN_ID}-01`,
        tracestate: `vendor=${TRACE_STATE_SECRET}`,
        baggage: `user.note=${BAGGAGE_SECRET}`,
        authorization: `Bearer ${registered.access_token}`,
        'x-api-key': apiKey,
        cookie: `session=${COOKIE_SECRET}; theme=dark`,
        'x-forwarded-for': `${FORWARDED_IP}, 100.64.0.2`,
        'x-gateway-client-ip': GATEWAY_CLIENT_IP,
        'x-gateway-proxy-secret': GATEWAY_PROXY_SECRET,
      },
    });
    expect(me.status).toBe(200);
    const meWithBearer = await send('/v1/core/auth/me', {
      headers: { authorization: `Bearer ${refreshed.access_token}` },
    });
    expect(meWithBearer.status).toBe(200);
    const meWithBogusBearer = await send('/v1/core/auth/me', { headers: { authorization: `Bearer ${BOGUS_BEARER}` } });
    expect(meWithBogusBearer.status).toBe(401);

    // Body validation failures with password-like values, and a body that cannot be parsed.
    const invalidRegister = await postJson('/v1/core/auth/register', {
      email: 'invalid-register@example.com',
      name: 'Invalid',
      password: INVALID_REGISTER_PASSWORD,
    });
    expect(invalidRegister.status).toBe(400);
    const invalidLogin = await postJson('/v1/core/auth/login', {
      email: 'not-an-email',
      password: INVALID_LOGIN_PASSWORD,
    });
    expect(invalidLogin.status).toBe(400);
    const unparsable = await postJson(
      '/v1/core/auth/login',
      `{"email":"${EMAIL}","password":${UNPARSABLE_BODY_SECRET}}`
    );
    expect(unparsable.status).toBeGreaterThanOrEqual(400);

    // A handler error whose message echoes the submitted email.
    const failedLookup = await postJson('/v1/core/auth/login', {
      email: FAILING_LOOKUP_EMAIL,
      password: REGISTER_PASSWORD,
    });
    expect(failedLookup.status).toBe(500);

    expect((await postJson('/v1/core/auth/logout', { refresh_token: refreshed.refresh_token })).status).toBe(204);

    // Root spans end after the response is sent; wait until every request's root span is exported.
    for (let attempt = 0; attempt < 200; attempt += 1) {
      await provider.forceFlush();
      const roots = (spans: InMemorySpanExporter) =>
        spans.getFinishedSpans().filter((s) => s.kind === SpanKind.SERVER).length;
      if (roots(redactedSpans) >= sentRequests && roots(rawSpans) >= sentRequests) break;
      await Bun.sleep(10);
    }

    redactedText = (await Promise.all(redactedSpans.getFinishedSpans().map(serializeSpan))).join('\n');
    rawText = (await Promise.all(rawSpans.getFinishedSpans().map(serializeSpan))).join('\n');
  });

  afterAll(async () => {
    await provider?.shutdown();
    trace.disable();
    context.disable();
    propagation.disable();
  });

  test('exports a root span for every request, with its child spans', () => {
    const spans = redactedSpans.getFinishedSpans();
    expect(spans.filter((s) => s.kind === SpanKind.SERVER)).toHaveLength(sentRequests);
    expect(spans.length).toBeGreaterThan(sentRequests);
    expect(rawSpans.getFinishedSpans()).toHaveLength(spans.length);
  });

  test('the unredacted spans do carry what the client sent', () => {
    // Without the wrapper the plugin records every one of these, so the next test is meaningful.
    expect(sentSecrets.filter((secret) => !rawText.includes(secret))).toEqual([]);
  });

  test('no exported span contains a credential or personal data anywhere', () => {
    // 15 fixed values, 3 issued access/refresh token pairs and the raw API key.
    expect(secrets).toHaveLength(22);
    expect(sentSecrets.filter((secret) => !secrets.includes(secret))).toEqual([]);
    const leaked = secrets.filter((secret) => redactedText.includes(secret));
    expect(leaked).toEqual([]);
    expect(redactedText).not.toContain('mk_live_');
    expect(redactedText).not.toContain('eyJ');
  });

  test('keeps the fields needed to debug requests', () => {
    const spans = redactedSpans.getFinishedSpans();
    const login = findRoot(spans, 'POST', '/v1/core/auth/login', 200);
    expect(login.name).toBe('POST /v1/core/auth/login');
    expect(login.attributes['url.full']).toBe('http://localhost/v1/core/auth/login');
    expect(login.attributes['http.request.header.content-type']).toBe('application/json');
    expect(login.attributes['http.request.body.size']).toBeGreaterThan(0);
    expect(login.attributes['http.request.body']).toBeUndefined();
    expect(login.attributes['http.response.body']).toBeUndefined();

    const me = findRoot(spans, 'GET', '/v1/core/auth/me', 200);
    expect(me.attributes['url.full']).toBe('http://localhost/v1/core/auth/me');
    expect(me.attributes['url.query']).toBeUndefined();
    expect(me.attributes['client.address']).toBeUndefined();
    const headerAttributes = Object.keys(me.attributes).filter((k) => k.startsWith('http.request.header.'));
    expect(headerAttributes).toEqual([]);

    // The incoming trace context is honoured; only its client-supplied trace state is dropped.
    const isPropagatedRoot = (s: ReadableSpan) =>
      s.kind === SpanKind.SERVER && s.spanContext().traceId === PARENT_TRACE_ID;
    const propagated = spans.filter(isPropagatedRoot);
    expect(propagated).toHaveLength(1);
    expect(propagated[0]?.parentSpanContext?.spanId).toBe(PARENT_SPAN_ID);
    expect(propagated[0]?.spanContext().traceState).toBeUndefined();
    const rawPropagated = rawSpans.getFinishedSpans().find(isPropagatedRoot);
    expect(rawPropagated?.spanContext().traceState?.serialize()).toBe(`vendor=${TRACE_STATE_SECRET}`);

    const failed = findRoot(spans, 'POST', '/v1/core/auth/login', 500);
    const exception = failed.events.find((e) => e.name === 'exception');
    expect(exception?.attributes).toEqual({ 'exception.type': 'Error' });
  });

  test('the OTLP payload sent to a collector carries the redacted spans only', async () => {
    const received: string[] = [];
    const collector = Bun.serve({
      hostname: '127.0.0.1',
      port: 0,
      async fetch(req) {
        received.push(await req.text());
        return Response.json({});
      },
    });
    const otlp = new OTLPTraceExporter({ url: `http://127.0.0.1:${collector.port}/v1/traces` });
    try {
      const spans = redactedSpans.getFinishedSpans();
      const result = await new Promise<ExportResult>((resolve) => otlp.export(spans, resolve));
      expect(result.code).toBe(0);

      const payload = received.join('\n');
      const login = findRoot(spans, 'POST', '/v1/core/auth/login', 200);
      expect(payload).toContain(login.spanContext().traceId);
      expect(payload).toContain('POST /v1/core/auth/login');
      expect(secrets.filter((secret) => payload.includes(secret))).toEqual([]);
    } finally {
      await otlp.shutdown();
      await collector.stop(true);
    }
  });
});
