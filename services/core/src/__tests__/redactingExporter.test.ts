import { describe, expect, test } from 'bun:test';
import { createTraceState, ROOT_CONTEXT, SpanKind, SpanStatusCode, TraceFlags, trace } from '@opentelemetry/api';
import {
  InMemorySpanExporter,
  type ReadableSpan,
  SimpleSpanProcessor,
  type SpanExporter,
  TracerProvider,
} from '@opentelemetry/sdk-trace';
import { t, ValidationError } from 'elysia';
import {
  MAX_STRING_VALUE_LENGTH,
  maskCredentials,
  RedactingSpanExporter,
  redactAttributes,
  redactSpan,
} from '../telemetry/redacting-exporter.js';

/**
 * A JWT-shaped string for the masking tests, assembled at runtime so that no token-shaped literal
 * sits in the source (secret scanners flag those). It is not signed by any real key.
 */
const b64url = (text: string): string => Buffer.from(text).toString('base64url');
const FAKE_JWT = [b64url('{"alg":"HS256"}'), b64url('{"sub":"user"}'), b64url('signature-secret')].join('.');

type ExportResult = Parameters<Parameters<SpanExporter['export']>[1]>[0];

/** Real SDK pipeline: tracer -> SimpleSpanProcessor -> RedactingSpanExporter -> in-memory exporter. */
function createPipeline() {
  const redacted = new InMemorySpanExporter();
  const raw = new InMemorySpanExporter();
  const provider = new TracerProvider({
    spanProcessors: [
      new SimpleSpanProcessor({ exporter: new RedactingSpanExporter(redacted) }),
      new SimpleSpanProcessor({ exporter: raw }),
    ],
  });
  return {
    tracer: provider.getTracer('redaction-test'),
    async flush() {
      await provider.forceFlush();
      return { redacted: redacted.getFinishedSpans(), raw: raw.getFinishedSpans() };
    },
  };
}

function byName(spans: ReadableSpan[], name: string): ReadableSpan {
  const span = spans.find((s) => s.name === name);
  if (!span) throw new Error(`span "${name}" was not exported`);
  return span;
}

/** Attributes in the shape @elysiajs/opentelemetry records on its root span. */
const PLUGIN_ROOT_ATTRIBUTES = {
  'http.request.id': 'a1b2c3d4',
  'http.request.method': 'POST',
  'http.route': '/v1/core/auth/login',
  'url.path': '/v1/core/auth/login',
  'url.full': 'https://user:url-pass-secret@api.example.test/v1/core/auth/login?access_token=query-secret#frag-secret',
  'url.query': 'access_token=query-secret',
  'url.scheme': 'https',
  'http.request.header.accept': 'application/json',
  'http.request.header.content-type': 'application/json',
  'http.request.header.x-request-id': 'req-123',
  'http.request.header.authorization': 'Bearer header-bearer-secret',
  'http.request.header.x-api-key': 'mk_live_header_key_secret_0000000000',
  'http.request.header.cookie': 'session=cookie-secret',
  'http.request.header.x-forwarded-for': '203.0.113.7, 100.64.0.2',
  'http.request.header.x-gateway-client-ip': '203.0.113.8',
  'http.request.header.x-gateway-proxy-secret': 'gateway-secret',
  'http.request.cookie': JSON.stringify({ session: '"parsed-cookie-secret"' }),
  'http.request.body': JSON.stringify({ email: 'person@example.com', password: 'body-password-secret' }),
  'http.request.body.size': 64,
  'http.response.body': JSON.stringify({ access_token: 'response-token-secret' }),
  'http.response.body.size': 40,
  'http.response.header.content-type': 'application/json',
  'http.response.header.x-request-id': 'req-123',
  'http.response.header.set-cookie': 'session=set-cookie-secret',
  'http.response.header.access-control-allow-headers': 'Authorization, X-API-Key',
  'http.response.status_code': 200,
  'client.address': '203.0.113.7',
  'user_agent.original': 'test-agent/1.0',
  'server.address': 'api.example.test',
  'server.port': 443,
};

const ROOT_SECRETS = [
  'url-pass-secret',
  'query-secret',
  'frag-secret',
  'header-bearer-secret',
  'mk_live_header_key_secret_0000000000',
  'cookie-secret',
  '203.0.113.7',
  '203.0.113.8',
  'gateway-secret',
  'person@example.com',
  'body-password-secret',
  'response-token-secret',
];

describe('RedactingSpanExporter', () => {
  test('keeps only safe attributes on a root span recorded by the tracing plugin', async () => {
    const { tracer, flush } = createPipeline();
    tracer.startSpan('POST /v1/core/auth/login', { kind: SpanKind.SERVER, attributes: PLUGIN_ROOT_ATTRIBUTES }).end();

    const { redacted, raw } = await flush();
    const span = byName(redacted, 'POST /v1/core/auth/login');

    expect(span.attributes).toEqual({
      'http.request.id': 'a1b2c3d4',
      'http.request.method': 'POST',
      'http.route': '/v1/core/auth/login',
      'url.path': '/v1/core/auth/login',
      'url.full': 'https://api.example.test/v1/core/auth/login',
      'url.scheme': 'https',
      'http.request.header.accept': 'application/json',
      'http.request.header.content-type': 'application/json',
      'http.request.header.x-request-id': 'req-123',
      'http.request.body.size': 64,
      'http.response.body.size': 40,
      'http.response.header.content-type': 'application/json',
      'http.response.header.x-request-id': 'req-123',
      'http.response.status_code': 200,
      'user_agent.original': 'test-agent/1.0',
      'server.address': 'api.example.test',
      'server.port': 443,
    });
    const exported = JSON.stringify(span.attributes);
    for (const secret of ROOT_SECRETS) expect(exported).not.toContain(secret);

    // The unredacted span seen by other processors still carries everything.
    expect(byName(raw, 'POST /v1/core/auth/login').attributes).toEqual(PLUGIN_ROOT_ATTRIBUTES);
  });

  test('redacts child spans, span names, links and events, not just the root span', async () => {
    const { tracer, flush } = createPipeline();
    const root = tracer.startSpan('Root', { kind: SpanKind.SERVER });
    const parent = trace.setSpan(ROOT_CONTEXT, root);
    const linked = tracer.startSpan('linked');
    linked.end();

    const child = tracer.startSpan(
      'GET /callback?code=name-secret',
      {
        attributes: {
          'http.url': 'http://hooks.example.test/callback?code=child-url-secret',
          'http.target': '/callback?code=child-target-secret#frag',
          'http.request.header.authorization': 'Bearer child-bearer-secret',
          'http.request.header.content-type': 'application/json',
          'app.note': 'see https://u:userinfo-secret@hooks.example.test/x?sig=embedded-secret for details',
          'app.tags': ['ok', 'Bearer array-secret'],
          'app.user.password': 'key-name-secret',
          'db.operation': 'SELECT',
        },
        links: [
          {
            context: linked.spanContext(),
            attributes: {
              'link.reason': 'retry',
              'link.url': 'https://example.test/next?token=link-query-secret',
              'link.session': 'link-session-secret',
            },
          },
        ],
      },
      parent
    );
    child.addEvent('cache.miss', { 'cache.key': 'users', 'session.id': 'event-session-secret' });
    child.end();
    root.end();

    const { redacted } = await flush();
    const span = byName(redacted, 'GET /callback');

    expect(span.parentSpanContext?.spanId).toBe(root.spanContext().spanId);
    expect(span.attributes).toEqual({
      'http.url': 'http://hooks.example.test/callback',
      'http.target': '/callback',
      'http.request.header.content-type': 'application/json',
      'app.note': 'see https://hooks.example.test/x for details',
      'app.tags': ['ok', 'Bearer [REDACTED]'],
      'db.operation': 'SELECT',
    });
    expect(span.links).toHaveLength(1);
    expect(span.links[0]?.context).toEqual(linked.spanContext());
    expect(span.links[0]?.attributes).toEqual({ 'link.reason': 'retry', 'link.url': 'https://example.test/next' });
    expect(span.events.map((e) => [e.name, e.attributes])).toEqual([['cache.miss', { 'cache.key': 'users' }]]);
    expect(JSON.stringify([span.name, span.attributes, span.links, span.events])).not.toMatch(/secret/);
  });

  test('drops error messages and stack traces that can echo request input but keeps error types', async () => {
    const submitted = { email: 'person@example.com', password: 'validation-password-secret' };
    const validationError = new ValidationError(
      'body',
      t.Object({ email: t.String(), password: t.String({ minLength: 32 }) }),
      submitted
    );
    // Precondition: Elysia's validation error message embeds the submitted value.
    expect(validationError.message).toContain('validation-password-secret');

    const { tracer, flush } = createPipeline();
    const handle = tracer.startSpan('Handle');
    handle.setAttributes({ 'error.type': 'ValidationError', 'error.stack': validationError.stack ?? '' });
    handle.setStatus({ code: SpanStatusCode.ERROR, message: validationError.message });
    handle.recordException(validationError);
    handle.end();

    const plain = tracer.startSpan('Plain');
    plain.recordException('lookup failed for person@example.com');
    plain.setAttribute('error.type', 'not a type: person@example.com');
    plain.end();

    const aborted = tracer.startSpan('Aborted');
    aborted.setStatus({ code: SpanStatusCode.ERROR, message: 'Request aborted' });
    aborted.end();

    const { redacted } = await flush();
    const handleSpan = byName(redacted, 'Handle');
    expect(handleSpan.attributes).toEqual({ 'error.type': 'ValidationError' });
    expect(handleSpan.status).toEqual({ code: SpanStatusCode.ERROR });
    expect(handleSpan.events).toHaveLength(1);
    expect(handleSpan.events[0]?.name).toBe('exception');
    expect(handleSpan.events[0]?.attributes).toEqual({ 'exception.type': 'VALIDATION' });

    const plainSpan = byName(redacted, 'Plain');
    expect(plainSpan.attributes).toEqual({});
    expect(plainSpan.events[0]?.attributes).toEqual({});

    expect(byName(redacted, 'Aborted').status).toEqual({ code: SpanStatusCode.ERROR, message: 'Request aborted' });

    const exported = JSON.stringify(redacted.map((s) => [s.name, s.attributes, s.events, s.status]));
    expect(exported).not.toContain('validation-password-secret');
    expect(exported).not.toContain('person@example.com');
  });

  test('masks credential-shaped values inside attributes that are otherwise kept', () => {
    const jwt = FAKE_JWT;
    expect(
      redactAttributes({
        'user_agent.original': `probe/1.0 (Bearer ua-bearer-secret)`,
        'url.path': '/v1/core/files/mk_live_path_key_secret_000000',
        'http.request.header.x-request-id': jwt,
      })
    ).toEqual({
      'user_agent.original': 'probe/1.0 (Bearer [REDACTED])',
      'url.path': '/v1/core/files/[REDACTED]',
      'http.request.header.x-request-id': '[REDACTED]',
    });
  });

  test('masks URLs and tokens that are glued to a preceding word', () => {
    const jwt = FAKE_JWT;
    expect(maskCredentials('probe_https://u:glued-userinfo-secret@h.example.test/x?token=glued-query-secret')).toBe(
      'probe_https://h.example.test/x'
    );
    expect(maskCredentials('-https://u:dash-secret@h.example.test/#frag-secret')).toBe('-https://h.example.test/');
    expect(maskCredentials('1wss://h.example.test/live?sig=digit-secret')).toBe('1wss://h.example.test/live');
    expect(maskCredentials(`req_${jwt}`)).toBe('[REDACTED]');
    expect(maskCredentials(`trace ${jwt}.extra end`)).toBe('trace [REDACTED] end');
    expect(maskCredentials('key_mk_live_glued_key_secret_0000')).toBe('key_[REDACTED]');
    expect(maskCredentials('auth_Bearer glued-bearer-secret')).toBe('auth_Bearer [REDACTED]');
    // Ordinary text, version numbers and dotted names are left alone.
    expect(maskCredentials('Mozilla/5.0 (X11; Linux x86_64) curl/8.11.1 eyJ a.b.c')).toBe(
      'Mozilla/5.0 (X11; Linux x86_64) curl/8.11.1 eyJ a.b.c'
    );
  });

  test('caps long string values and drops the word that crosses the limit', async () => {
    // The limit falls 30 characters into the last word.
    const filler = 'w '.repeat((MAX_STRING_VALUE_LENGTH - 30) / 2);
    const jwt = FAKE_JWT;
    const redacted = redactAttributes({
      // Cut just before the `@` that marks the userinfo, the URL would no longer look like it has any.
      'user_agent.original': `${filler}https://user:straddling-secret@h.example.test/x?q=straddling-query`,
      // Cut before its second dot, the JWT would no longer look like one.
      'http.request.header.accept': `${filler}${jwt}`,
      // No whitespace at all: nothing before the limit can be kept.
      'url.path': `/v1/core/users/${'x'.repeat(MAX_STRING_VALUE_LENGTH * 4)}`,
      // The limit falls exactly on a word boundary, so the last full word is kept.
      'http.request.header.content-type': `${'a'.repeat(MAX_STRING_VALUE_LENGTH)} tail`,
      'http.request.header.x-request-id': 'r'.repeat(MAX_STRING_VALUE_LENGTH),
    });

    expect(redacted['user_agent.original']).toBe(`${filler}[TRUNCATED]`);
    expect(redacted['http.request.header.accept']).toBe(`${filler}[TRUNCATED]`);
    expect(redacted['url.path']).toBe('[TRUNCATED]');
    expect(redacted['http.request.header.content-type']).toBe(`${'a'.repeat(MAX_STRING_VALUE_LENGTH)}[TRUNCATED]`);
    expect(redacted['http.request.header.x-request-id']).toBe('r'.repeat(MAX_STRING_VALUE_LENGTH));
    expect(JSON.stringify(redacted)).not.toMatch(/straddling|eyJ|user:|\[REDACTED\]/);

    const { tracer, flush } = createPipeline();
    tracer.startSpan(`GET /v1/core/users/${'y'.repeat(MAX_STRING_VALUE_LENGTH * 2)}`).end();
    tracer.startSpan('Plain').addEvent(`note ${'z'.repeat(MAX_STRING_VALUE_LENGTH * 2)}`).end();
    const spans = (await flush()).redacted;
    expect(spans.map((s) => s.name)).toEqual(['GET [TRUNCATED]', 'Plain']);
    expect(byName(spans, 'Plain').events[0]?.name).toBe('note [TRUNCATED]');
  });

  test('redaction time grows linearly with the length of client-controlled values', () => {
    // Shapes that make a backtracking pattern rescan the rest of the value from every start position.
    const shapes = ['a.', 'eyJ-', '-a', 'eyJ.', 'eyJa.b ', 'eyJx.eyJx.', 'x:// ', 'Bearer ', 'mk_live_ ', '_eyJ'];
    const size = 64 * 1024;
    for (const shape of shapes) {
      const value = shape.repeat(Math.ceil(size / shape.length)).slice(0, size);
      const started = performance.now();
      maskCredentials(value);
      redactAttributes({ 'user_agent.original': value, 'url.path': value, 'http.request.header.accept': value });
      const elapsedMs = performance.now() - started;
      // Linear redaction of these values takes about a millisecond; a quadratic pattern takes hundreds.
      expect({ shape, slow: elapsedMs > 50 }).toEqual({ shape, slow: false });
    }
  });

  test('drops the client-supplied trace state but keeps trace and span IDs', async () => {
    const remoteParent = {
      traceId: '0af7651916cd43dd8448eb211c80319c',
      spanId: 'b7ad6b7169203331',
      traceFlags: TraceFlags.SAMPLED,
      isRemote: true,
      traceState: createTraceState('vendor=tracestate-secret'),
    };
    const { tracer, flush } = createPipeline();
    const linked = tracer.startSpan('linked', {}, trace.setSpanContext(ROOT_CONTEXT, remoteParent));
    linked.end();
    tracer
      .startSpan(
        'Server',
        { kind: SpanKind.SERVER, links: [{ context: linked.spanContext(), attributes: { 'link.reason': 'retry' } }] },
        trace.setSpanContext(ROOT_CONTEXT, remoteParent)
      )
      .end();

    const { redacted, raw } = await flush();
    const original = byName(raw, 'Server');
    // Precondition: the SDK copies the parent's trace state into every span of the trace.
    expect(original.spanContext().traceState?.serialize()).toBe('vendor=tracestate-secret');
    expect(original.links[0]?.context.traceState?.serialize()).toBe('vendor=tracestate-secret');

    const span = byName(redacted, 'Server');
    const { traceState: _originalState, ...ids } = original.spanContext();
    expect(span.spanContext()).toEqual(ids);
    expect(span.spanContext()).toBe(span.spanContext());
    expect(span.parentSpanContext).toEqual({
      traceId: remoteParent.traceId,
      spanId: remoteParent.spanId,
      traceFlags: remoteParent.traceFlags,
      isRemote: true,
    });
    expect(span.links[0]?.context.traceState).toBeUndefined();
    expect(span.links[0]?.context.spanId).toBe(linked.spanContext().spanId);
    expect(span.links[0]?.attributes).toEqual({ 'link.reason': 'retry' });
    expect(byName(redacted, 'linked').spanContext().traceState).toBeUndefined();

    // The original span keeps its trace state for other processors.
    expect(original.spanContext().traceState?.serialize()).toBe('vendor=tracestate-secret');
  });

  test('redacts nested map values and drops values it cannot inspect', () => {
    expect(
      redactAttributes({
        'app.config': {
          endpoint: 'https://hooks.example.test/?t=map-query-secret',
          apiKey: 'map-key-secret',
          nested: { password: 'deep-secret', retries: 3 },
        },
        'app.blob': new Uint8Array([1, 2, 3]),
        'app.count': 2,
        'app.flag': false,
        'app.none': null,
      })
    ).toEqual({
      'app.config': { endpoint: 'https://hooks.example.test/', nested: { retries: 3 } },
      'app.count': 2,
      'app.flag': false,
      'app.none': null,
    });
  });

  test('returns a view that keeps span methods and shared references without mutating the original', async () => {
    const { tracer, flush } = createPipeline();
    const root = tracer.startSpan('Root', { kind: SpanKind.SERVER });
    const child = tracer.startSpan(
      'Child',
      { attributes: { 'http.request.body': 'body-secret', 'db.operation': 'SELECT' } },
      trace.setSpan(ROOT_CONTEXT, root)
    );
    child.addEvent('note', { 'app.token': 'event-token-secret' });
    child.end();
    root.end();

    const { raw } = await flush();
    const original = byName(raw, 'Child');
    const view = redactSpan(original);

    expect(Object.getPrototypeOf(view)).toBe(original);
    expect(view.spanContext()).toBe(original.spanContext());
    expect(view.parentSpanContext).toBe(original.parentSpanContext);
    expect(view.resource).toBe(original.resource);
    expect(view.instrumentationScope).toBe(original.instrumentationScope);
    expect(view.kind).toBe(original.kind);
    expect(view.startTime).toBe(original.startTime);
    expect(view.endTime).toBe(original.endTime);
    expect(view.duration).toEqual(original.duration);
    expect(view.ended).toBe(true);
    expect(view.droppedAttributesCount).toBe(original.droppedAttributesCount);
    expect(view.attributes).toEqual({ 'db.operation': 'SELECT' });
    expect(view.events[0]?.attributes).toEqual({});

    // The original span is left untouched.
    expect(original.attributes).toEqual({ 'http.request.body': 'body-secret', 'db.operation': 'SELECT' });
    expect(original.events[0]?.attributes).toEqual({ 'app.token': 'event-token-secret' });
  });

  test('forwards export results, shutdown and forceFlush to the wrapped exporter', async () => {
    const received: ReadableSpan[][] = [];
    const calls: string[] = [];
    const failure: ExportResult = { code: 1, error: new Error('collector unavailable') };
    const inner: SpanExporter = {
      export(spans, resultCallback) {
        received.push(spans);
        resultCallback(failure);
      },
      async shutdown() {
        calls.push('shutdown');
      },
      async forceFlush() {
        calls.push('forceFlush');
      },
    };
    const exporter = new RedactingSpanExporter(inner);

    const { tracer, flush } = createPipeline();
    tracer
      .startSpan('Root', { attributes: { 'http.request.header.cookie': 'cookie-secret', 'url.scheme': 'https' } })
      .end();
    const { raw } = await flush();

    const result = await new Promise<ExportResult>((resolve) => exporter.export(raw, resolve));
    expect(result).toBe(failure);
    expect(received).toHaveLength(1);
    expect(received[0]?.[0]?.attributes).toEqual({ 'url.scheme': 'https' });
    expect(received[0]?.[0]?.spanContext()).toBe(raw[0]!.spanContext());

    await exporter.forceFlush();
    await exporter.shutdown();
    expect(calls).toEqual(['forceFlush', 'shutdown']);

    const withoutFlush = new RedactingSpanExporter({ export: () => {}, shutdown: async () => {} });
    await expect(withoutFlush.forceFlush()).resolves.toBeUndefined();
  });

  test('reports a failed export instead of forwarding spans it could not redact', async () => {
    let forwarded = false;
    const exporter = new RedactingSpanExporter({
      export() {
        forwarded = true;
      },
      shutdown: async () => {},
    });
    const unreadable = {
      name: 'broken',
      get attributes(): never {
        throw new Error('attributes unavailable');
      },
    } as unknown as ReadableSpan;

    const result = await new Promise<ExportResult>((resolve) => exporter.export([unreadable], resolve));
    expect(result.code).toBe(1);
    expect(result.error?.message).toBe('attributes unavailable');
    expect(forwarded).toBe(false);
  });
});
