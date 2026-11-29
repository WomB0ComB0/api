package telemetry

import (
	"context"
	"errors"

	"go.opentelemetry.io/otel/attribute"
	sdktrace "go.opentelemetry.io/otel/sdk/trace"
	"go.opentelemetry.io/otel/trace"
)

// errRedactionFailed carries no detail from the span or the panic, since either could hold the data
// redaction exists to keep out of the telemetry pipeline.
var errRedactionFailed = errors.New("telemetry: span redaction failed; spans were not exported")

// RedactingExporter is a span exporter wrapper that removes credentials and personal data from every
// span before it reaches the wrapped exporter.
//
// otelhttp records the client address (taken verbatim from the client-controlled X-Forwarded-For
// header, or the peer address), the peer address and port, and the user agent on every server span,
// and instrumented code can add headers, URLs with query strings and error messages. This wrapper
// drops client addresses, query strings, all but an allowlist of headers, error messages, stack
// traces, free-text status descriptions and the incoming trace state; it masks credential-shaped
// substrings and caps the length of the string values it keeps, and keeps error type names so
// failures stay diagnosable. The spans handed to ExportSpans are never modified, so other span
// processors still see them unchanged.
type RedactingExporter struct {
	next sdktrace.SpanExporter
}

var _ sdktrace.SpanExporter = (*RedactingExporter)(nil)

// NewRedactingExporter wraps next so that it only ever receives redacted spans.
func NewRedactingExporter(next sdktrace.SpanExporter) *RedactingExporter {
	return &RedactingExporter{next: next}
}

// ExportSpans redacts spans and forwards the redacted views to the wrapped exporter. If redaction
// fails, it returns an error and exports nothing rather than fall back to the unredacted spans.
func (e *RedactingExporter) ExportSpans(ctx context.Context, spans []sdktrace.ReadOnlySpan) error {
	redacted, err := redactSpans(spans)
	if err != nil {
		return err
	}
	return e.next.ExportSpans(ctx, redacted)
}

// Shutdown shuts down the wrapped exporter.
func (e *RedactingExporter) Shutdown(ctx context.Context) error {
	return e.next.Shutdown(ctx)
}

func redactSpans(spans []sdktrace.ReadOnlySpan) (redacted []sdktrace.ReadOnlySpan, err error) {
	defer func() {
		if recover() != nil {
			redacted, err = nil, errRedactionFailed
		}
	}()
	redacted = make([]sdktrace.ReadOnlySpan, len(spans))
	for i, span := range spans {
		redacted[i] = redactSpan(span)
	}
	return redacted, nil
}

// redactedSpan is a redacted view of a span. Embedding the original ReadOnlySpan provides the
// interface's unexported method and passes through everything that cannot carry client data
// (kind, timestamps, resource, instrumentation scope, dropped and child counts). The methods below
// return redacted copies computed once, when the view is created.
type redactedSpan struct {
	sdktrace.ReadOnlySpan

	name        string
	spanContext trace.SpanContext
	parent      trace.SpanContext
	attributes  []attribute.KeyValue
	events      []sdktrace.Event
	links       []sdktrace.Link
	status      sdktrace.Status
}

var _ sdktrace.ReadOnlySpan = (*redactedSpan)(nil)

func redactSpan(span sdktrace.ReadOnlySpan) sdktrace.ReadOnlySpan {
	status := span.Status()
	return &redactedSpan{
		ReadOnlySpan: span,
		name:         redactSpanName(span.Name()),
		spanContext:  withoutTraceState(span.SpanContext()),
		parent:       withoutTraceState(span.Parent()),
		attributes:   redactAttributes(span.Attributes()),
		events:       redactEvents(span.Events()),
		links:        redactLinks(span.Links()),
		status:       sdktrace.Status{Code: status.Code, Description: redactStatusDescription(status.Description)},
	}
}

func (s *redactedSpan) Name() string                     { return s.name }
func (s *redactedSpan) SpanContext() trace.SpanContext   { return s.spanContext }
func (s *redactedSpan) Parent() trace.SpanContext        { return s.parent }
func (s *redactedSpan) Attributes() []attribute.KeyValue { return s.attributes }
func (s *redactedSpan) Events() []sdktrace.Event         { return s.events }
func (s *redactedSpan) Links() []sdktrace.Link           { return s.links }
func (s *redactedSpan) Status() sdktrace.Status          { return s.status }

// withoutTraceState returns sc without its W3C trace state. The trace state is opaque vendor data
// copied from the incoming tracestate header, so the client controls it; trace and span IDs, flags
// and the remote marker are kept.
func withoutTraceState(sc trace.SpanContext) trace.SpanContext {
	if sc.TraceState().Len() == 0 {
		return sc
	}
	return sc.WithTraceState(trace.TraceState{})
}

func redactEvents(events []sdktrace.Event) []sdktrace.Event {
	if len(events) == 0 {
		return nil
	}
	redacted := make([]sdktrace.Event, len(events))
	for i, event := range events {
		redacted[i] = sdktrace.Event{
			Name:                  scrubString(event.Name),
			Attributes:            redactAttributes(event.Attributes),
			DroppedAttributeCount: event.DroppedAttributeCount,
			Time:                  event.Time,
		}
	}
	return redacted
}

func redactLinks(links []sdktrace.Link) []sdktrace.Link {
	if len(links) == 0 {
		return nil
	}
	redacted := make([]sdktrace.Link, len(links))
	for i, link := range links {
		redacted[i] = sdktrace.Link{
			SpanContext:           withoutTraceState(link.SpanContext),
			Attributes:            redactAttributes(link.Attributes),
			DroppedAttributeCount: link.DroppedAttributeCount,
		}
	}
	return redacted
}
