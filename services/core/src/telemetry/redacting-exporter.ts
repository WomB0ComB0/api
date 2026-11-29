import type { ReadableSpan, SpanExporter, TimedEvent } from '@opentelemetry/sdk-trace';

type Attributes = ReadableSpan['attributes'];
type SpanLink = ReadableSpan['links'][number];
type SpanStatus = ReadableSpan['status'];
type SpanContext = ReturnType<ReadableSpan['spanContext']>;
type ExportResult = Parameters<Parameters<SpanExporter['export']>[1]>[0];

/** `ExportResultCode.FAILED` from `@opentelemetry/core`, which this service does not depend on directly. */
const EXPORT_RESULT_FAILED = 1 satisfies ExportResult['code'];

const REQUEST_HEADER_PREFIX = 'http.request.header.';
const RESPONSE_HEADER_PREFIX = 'http.response.header.';

/** Request headers that may be exported. Every other `http.request.header.*` attribute is dropped. */
export const ALLOWED_REQUEST_HEADERS: ReadonlySet<string> = new Set([
  'accept',
  'content-length',
  'content-type',
  'x-request-id',
]);

/** Response headers that may be exported. Every other `http.response.header.*` attribute is dropped. */
export const ALLOWED_RESPONSE_HEADERS: ReadonlySet<string> = new Set([
  'cache-control',
  'content-length',
  'content-type',
  'ratelimit-limit',
  'ratelimit-policy',
  'ratelimit-remaining',
  'ratelimit-reset',
  'retry-after',
  'x-request-id',
]);

/**
 * Attributes that are always dropped:
 * - request/response bodies and parsed cookies (credentials, tokens, personal data)
 * - the raw query string (tokens can arrive as query parameters)
 * - client network addresses (personal data; the plugin copies X-Forwarded-For here verbatim)
 * - free-text error messages and stack traces, which can echo request input (Elysia validation
 *   errors embed the submitted value, JSON parse errors quote the body, driver errors quote values)
 */
const DROPPED_ATTRIBUTES: ReadonlySet<string> = new Set([
  'http.request.body',
  'http.response.body',
  'http.request.cookie',
  'url.query',
  'client.address',
  'client.port',
  'http.client_ip',
  'net.peer.ip',
  'network.peer.address',
  'exception.message',
  'exception.stacktrace',
  'error.message',
  'error.stack',
]);

/** Attribute names that suggest a credential, wherever they appear (including nested map keys). */
const SENSITIVE_KEY_PATTERN = /authorization|cookie|passw(or)?d|secret|token|api[-_.]?key|session|credential/i;

/** Attributes holding a URL or request target whose query string and fragment must not be exported. */
const URL_ATTRIBUTES: ReadonlySet<string> = new Set([
  'url.full',
  'url.original',
  'url.path',
  'http.url',
  'http.target',
]);

/** Attributes that must hold an error class name or code; anything else is dropped. */
const ERROR_TYPE_ATTRIBUTES: ReadonlySet<string> = new Set(['exception.type', 'error.type']);
const ERROR_TYPE_PATTERN = /^[\w$.:-]{1,128}$/;

/** Fixed status messages set by the tracing plugin itself; any other status message is dropped. */
const SAFE_STATUS_MESSAGES: ReadonlySet<string> = new Set(['Request aborted']);

const REDACTED = '[REDACTED]';
const TRUNCATED = '[TRUNCATED]';

/**
 * Longest string value that is exported. Several kept values (user agent, URL path, some headers)
 * are chosen by the client, so this bounds the work and the exported size per value.
 */
export const MAX_STRING_VALUE_LENGTH = 2048;

// Redaction runs synchronously on every exported string, much of it client-controlled, so each
// pattern below must take time linear in the input length. Every pattern either starts at a fixed
// literal or only at the start of a character run (enforced by a lookbehind), and none of them can
// rescan the rest of the string from many start positions.

/** URL with any scheme, including one glued to a preceding word (`probe_https://…`). */
const ABSOLUTE_URL_PATTERN = /(?<![a-z\d+.-])([a-z\d+.-]*:\/\/)(?:[^\s/?#@]*@)?([^\s?#]*)(?:[?#]\S*)?/gi;
const AUTH_SCHEME_PATTERN = /(?<![a-z\d])(Bearer|Basic)\s+[\w\-.~+/]+=*/gi;
const API_KEY_PATTERN = /mk_live_[\w-]+/g;
/** Runs of the characters a JWT (and any word glued to it) is made of. */
const TOKEN_RUN_PATTERN = /[\w.-]+/g;
const JWT_MARKER = 'eyJ';
const WHITESPACE_PATTERN = /\s/;
/** The last whitespace character together with the (possibly empty) word after it. */
const LAST_WORD_PATTERN = /\s\S*$/;

function stripQueryAndFragment(value: string): string {
  const cut = value.search(/[?#]/);
  return cut === -1 ? value : value.slice(0, cut);
}

/**
 * Caps `value` at `MAX_STRING_VALUE_LENGTH` characters. The word that crosses the limit is dropped
 * whole, so a URL or token cut in half cannot survive in a form the masking no longer recognises.
 */
function truncate(value: string): string {
  if (value.length <= MAX_STRING_VALUE_LENGTH) return value;
  const end = WHITESPACE_PATTERN.test(value.charAt(MAX_STRING_VALUE_LENGTH))
    ? MAX_STRING_VALUE_LENGTH
    : value.slice(0, MAX_STRING_VALUE_LENGTH).search(LAST_WORD_PATTERN) + 1;
  return `${value.slice(0, end)}${TRUNCATED}`;
}

/** True when a run of `[\w.-]` characters contains `eyJ…` followed by two dot-separated segments. */
function containsJwt(run: string): boolean {
  const segments = run.split('.');
  for (let i = 0; i + 2 < segments.length; i += 1) {
    const segment = segments[i] ?? '';
    const at = segment.indexOf(JWT_MARKER);
    if (at !== -1 && at + JWT_MARKER.length < segment.length && (segments[i + 1] ?? '').length > 0) return true;
  }
  return false;
}

/** Replaces every character run that contains a JWT, including any word glued to the token. */
function maskJwts(value: string): string {
  if (!value.includes(JWT_MARKER)) return value;
  return value.replace(TOKEN_RUN_PATTERN, (run) => (containsJwt(run) ? REDACTED : run));
}

/**
 * Removes userinfo, query and fragment from embedded URLs and masks credential-shaped substrings
 * (Bearer/Basic credentials, API keys, JWTs). Takes time linear in the length of `value`.
 */
export function maskCredentials(value: string): string {
  return maskJwts(
    value
      .replace(ABSOLUTE_URL_PATTERN, '$1$2')
      .replace(AUTH_SCHEME_PATTERN, `$1 ${REDACTED}`)
      .replace(API_KEY_PATTERN, REDACTED)
  );
}

function scrubString(value: string): string {
  return maskCredentials(truncate(value));
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isAttributeKeyAllowed(key: string): boolean {
  if (DROPPED_ATTRIBUTES.has(key)) return false;
  if (key.startsWith(REQUEST_HEADER_PREFIX)) {
    return ALLOWED_REQUEST_HEADERS.has(key.slice(REQUEST_HEADER_PREFIX.length).toLowerCase());
  }
  if (key.startsWith(RESPONSE_HEADER_PREFIX)) {
    return ALLOWED_RESPONSE_HEADERS.has(key.slice(RESPONSE_HEADER_PREFIX.length).toLowerCase());
  }
  return !SENSITIVE_KEY_PATTERN.test(key);
}

/** Returns the exportable form of an attribute value, or `undefined` to drop it. */
function redactValue(key: string, value: unknown): unknown {
  if (typeof value === 'string') {
    if (ERROR_TYPE_ATTRIBUTES.has(key)) return ERROR_TYPE_PATTERN.test(value) ? value : undefined;
    return scrubString(URL_ATTRIBUTES.has(key) ? stripQueryAndFragment(value) : value);
  }
  if (value === null || typeof value === 'number' || typeof value === 'boolean') return value;
  if (Array.isArray(value)) {
    return value.map((item: unknown) => (item === null || item === undefined ? item : redactValue(key, item)));
  }
  if (isPlainObject(value)) return redactAttributes(value);
  // Binary payloads and anything that is not a plain attribute value cannot be inspected.
  return undefined;
}

/** Returns a new attribute map with credential-bearing and personal attributes removed. */
export function redactAttributes(attributes: Attributes): Attributes {
  const redacted: Attributes = {};
  for (const [key, value] of Object.entries(attributes)) {
    if (!isAttributeKeyAllowed(key)) continue;
    const safe = redactValue(key, value);
    if (safe !== undefined) redacted[key] = safe;
  }
  return redacted;
}

function redactEvent(event: TimedEvent): TimedEvent {
  const { attributes, ...rest } = event;
  const name = scrubString(event.name);
  return attributes ? { ...rest, name, attributes: redactAttributes(attributes) } : { ...rest, name };
}

/**
 * Returns `context` without its W3C `tracestate`. The trace state is opaque vendor data copied from
 * the incoming `tracestate` header, so the client controls it; trace and span IDs and flags are kept.
 */
function withoutTraceState(context: SpanContext): SpanContext {
  if (context.traceState === undefined) return context;
  const { traceState: _clientSupplied, ...rest } = context;
  return rest;
}

function redactLink(link: SpanLink): SpanLink {
  const { attributes, ...rest } = link;
  const context = withoutTraceState(link.context);
  return attributes ? { ...rest, context, attributes: redactAttributes(attributes) } : { ...rest, context };
}

function redactStatus(status: SpanStatus): SpanStatus {
  if (status.message === undefined || SAFE_STATUS_MESSAGES.has(status.message)) return status;
  return { code: status.code };
}

/**
 * Returns a redacted view of `span`. The view inherits from the original span, so getters such as
 * `duration` and shared references such as `resource` keep working, while `name`, `attributes`,
 * `events`, `links` and `status` are replaced by redacted copies, and `spanContext()` and
 * `parentSpanContext` return the same IDs and flags without the client-supplied trace state. The
 * original span is not modified, so other span processors still see it unchanged.
 */
export function redactSpan(span: ReadableSpan): ReadableSpan {
  const overrides: Pick<ReadableSpan, 'name' | 'attributes' | 'events' | 'links' | 'status'> = {
    name: scrubString(stripQueryAndFragment(span.name)),
    attributes: redactAttributes(span.attributes),
    events: span.events.map(redactEvent),
    links: span.links.map(redactLink),
    status: redactStatus(span.status),
  };
  const descriptors: PropertyDescriptorMap = {};
  for (const [key, value] of Object.entries(overrides)) {
    descriptors[key] = { value, enumerable: true };
  }
  const context = withoutTraceState(span.spanContext());
  descriptors['spanContext'] = { value: () => context };
  if (span.parentSpanContext) {
    descriptors['parentSpanContext'] = { value: withoutTraceState(span.parentSpanContext), enumerable: true };
  }
  return Object.create(span, descriptors) as ReadableSpan;
}

/**
 * Span exporter wrapper that removes credentials and personal data from every span before it
 * reaches the wrapped exporter.
 *
 * `@elysiajs/opentelemetry` records every request header, the request and response bodies,
 * cookies, the full URL with its query string, the client address, and error messages on the
 * spans it creates. This wrapper keeps an allowlist of header attributes, drops bodies, cookies,
 * query strings, client addresses, error messages, stack traces and the incoming trace state, caps
 * the length of the string values it keeps, and keeps error class names so failures stay
 * diagnosable.
 */
export class RedactingSpanExporter implements SpanExporter {
  constructor(private readonly inner: SpanExporter) {}

  export(spans: ReadableSpan[], resultCallback: (result: ExportResult) => void): void {
    let redacted: ReadableSpan[];
    try {
      redacted = spans.map(redactSpan);
    } catch (err: unknown) {
      // Never fall back to exporting the unredacted spans.
      resultCallback({
        code: EXPORT_RESULT_FAILED,
        error: err instanceof Error ? err : new Error('Span redaction failed'),
      });
      return;
    }
    this.inner.export(redacted, resultCallback);
  }

  shutdown(): Promise<void> {
    return this.inner.shutdown();
  }

  forceFlush(): Promise<void> {
    return this.inner.forceFlush ? this.inner.forceFlush() : Promise.resolve();
  }
}
