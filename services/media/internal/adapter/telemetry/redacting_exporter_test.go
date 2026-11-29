package telemetry

import (
	"context"
	"errors"
	"fmt"
	"net/http"
	"net/http/httptest"
	"reflect"
	"strings"
	"testing"
	"time"

	"github.com/go-chi/chi/v5"
	"go.opentelemetry.io/contrib/instrumentation/net/http/otelhttp"
	"go.opentelemetry.io/otel/attribute"
	"go.opentelemetry.io/otel/codes"
	"go.opentelemetry.io/otel/propagation"
	"go.opentelemetry.io/otel/sdk/instrumentation"
	"go.opentelemetry.io/otel/sdk/resource"
	sdktrace "go.opentelemetry.io/otel/sdk/trace"
	"go.opentelemetry.io/otel/sdk/trace/tracetest"
	"go.opentelemetry.io/otel/trace"
)

const (
	// W3C example trace context, sent by the test client as an incoming parent.
	incomingTraceID = "4bf92f3577b34da6a3ce929d0e0e4736"
	incomingSpanID  = "00f067aa0ba902b7"
)

// dumpSpan renders everything an exporter can read from a span that could carry client data.
func dumpSpan(s tracetest.SpanStub) string {
	var b strings.Builder
	fmt.Fprintf(&b, "name=%s\nstatus=%s\nspanctx.tracestate=%s\nparent.tracestate=%s\n",
		s.Name, s.Status.Description, s.SpanContext.TraceState(), s.Parent.TraceState())
	for _, kv := range s.Attributes {
		fmt.Fprintf(&b, "attr %s=%s\n", kv.Key, kv.Value.String())
	}
	for _, e := range s.Events {
		fmt.Fprintf(&b, "event %s\n", e.Name)
		for _, kv := range e.Attributes {
			fmt.Fprintf(&b, "  attr %s=%s\n", kv.Key, kv.Value.String())
		}
	}
	for _, l := range s.Links {
		fmt.Fprintf(&b, "link tracestate=%s\n", l.SpanContext.TraceState())
		for _, kv := range l.Attributes {
			fmt.Fprintf(&b, "  attr %s=%s\n", kv.Key, kv.Value.String())
		}
	}
	return b.String()
}

func spanByKind(t *testing.T, spans tracetest.SpanStubs, kind trace.SpanKind) tracetest.SpanStub {
	t.Helper()
	for _, s := range spans {
		if s.SpanKind == kind {
			return s
		}
	}
	t.Fatalf("no %v span among %d exported spans", kind, len(spans))
	return tracetest.SpanStub{}
}

func findAttribute(attributes []attribute.KeyValue, key string) (attribute.Value, bool) {
	for _, kv := range attributes {
		if string(kv.Key) == key {
			return kv.Value, true
		}
	}
	return attribute.Value{}, false
}

func TestRedactingExporterRedactsOtelhttpServerSpans(t *testing.T) {
	const (
		clientIP        = "203.0.113.7"
		proxyIP         = "10.0.0.5"
		peerIP          = "192.0.2.1" // httptest.NewRequest's RemoteAddr
		queryToken      = "query-token-secret"
		cookieValue     = "cookie-session-secret"
		traceStateValue = "client-trace-state-secret"
		errorDetail     = "error-detail-secret"
		outgoingURL     = "https://user:pw-secret@r2.example.test/bucket/key?X-Amz-Signature=sig-secret"
	)

	inner := tracetest.NewInMemoryExporter()
	tp := newTracerProvider(inner, resource.Empty())
	t.Cleanup(func() { _ = tp.Shutdown(context.Background()) })
	// A second processor sees the spans the SDK hands to every processor, before redaction.
	raw := tracetest.NewSpanRecorder()
	tp.RegisterSpanProcessor(raw)

	router := chi.NewRouter()
	router.Get("/v1/media/assets/{id}", func(w http.ResponseWriter, r *http.Request) {
		span := trace.SpanFromContext(r.Context())
		// Instrumentation that records headers and full URLs would add attributes like these.
		span.SetAttributes(
			attribute.StringSlice("http.request.header.authorization", r.Header.Values("Authorization")),
			attribute.StringSlice("http.request.header.cookie", r.Header.Values("Cookie")),
			attribute.StringSlice("http.request.header.x-forwarded-for", r.Header.Values("X-Forwarded-For")),
			attribute.StringSlice("http.request.header.accept", r.Header.Values("Accept")),
			attribute.String("url.full", "http://"+r.Host+r.URL.RequestURI()),
			attribute.String("url.query", r.URL.RawQuery),
		)
		_, child := tp.Tracer("test").Start(r.Context(), "GET "+outgoingURL,
			trace.WithSpanKind(trace.SpanKindClient),
			trace.WithAttributes(attribute.String("url.full", outgoingURL)))
		child.End()

		lookupErr := fmt.Errorf("lookup %s failed: %w", r.URL.Query().Get("token"), errors.New(errorDetail))
		span.RecordError(lookupErr, trace.WithStackTrace(true))
		span.SetStatus(codes.Error, lookupErr.Error())
		http.Error(w, "not found", http.StatusNotFound)
	})
	handler := otelhttp.NewHandler(router, "media-service",
		otelhttp.WithTracerProvider(tp),
		otelhttp.WithPropagators(propagation.TraceContext{}),
	)

	req := httptest.NewRequest(http.MethodGet,
		"http://example.com/v1/media/assets/abc123?token="+queryToken+"&jwt="+fakeJWT, nil)
	req.Header.Set("X-Forwarded-For", clientIP+", "+proxyIP)
	req.Header.Set("Authorization", "Bearer "+fakeJWT)
	req.Header.Set("Cookie", "session="+cookieValue)
	req.Header.Set("Accept", "application/json")
	req.Header.Set("User-Agent", "probe/1.0 (Bearer ua-bearer-secret)")
	req.Header.Set("Traceparent", "00-"+incomingTraceID+"-"+incomingSpanID+"-01")
	req.Header.Set("Tracestate", "vendor="+traceStateValue)
	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, req)
	if rec.Code != http.StatusNotFound {
		t.Fatalf("status = %d, want 404", rec.Code)
	}
	if err := tp.ForceFlush(context.Background()); err != nil {
		t.Fatalf("ForceFlush: %v", err)
	}

	// The request really put personal data on the spans, and other processors still see it.
	rawServer := spanByKind(t, tracetest.SpanStubsFromReadOnlySpans(raw.Ended()), trace.SpanKindServer)
	if v, _ := findAttribute(rawServer.Attributes, "client.address"); v.AsString() != clientIP {
		t.Fatalf("otelhttp did not record client.address from X-Forwarded-For (got %q); the test proves nothing", v.AsString())
	}
	if rawServer.SpanContext.TraceState().Len() == 0 {
		t.Fatal("incoming tracestate was not propagated; the test proves nothing")
	}

	spans := inner.GetSpans()
	if len(spans) != 2 {
		t.Fatalf("exported %d spans, want 2", len(spans))
	}
	var dump strings.Builder
	for _, s := range spans {
		dump.WriteString(dumpSpan(s))
	}
	for _, secret := range []string{
		clientIP, proxyIP, peerIP, queryToken, cookieValue, traceStateValue, errorDetail,
		"eyJ", "pw-secret", "sig-secret", "ua-bearer-secret", "goroutine",
	} {
		if strings.Contains(dump.String(), secret) {
			t.Errorf("exported spans contain %q:\n%s", secret, dump.String())
		}
	}

	server := spanByKind(t, spans, trace.SpanKindServer)
	for _, key := range []string{
		"client.address", "network.peer.address", "network.peer.port", "url.query",
		"http.request.header.authorization", "http.request.header.cookie", "http.request.header.x-forwarded-for",
	} {
		if _, found := findAttribute(server.Attributes, key); found {
			t.Errorf("exported server span still has %s", key)
		}
	}
	for key, want := range map[string]string{
		"http.request.method":        "GET",
		"url.scheme":                 "http",
		"server.address":             "example.com",
		"url.path":                   "/v1/media/assets/abc123",
		"url.full":                   "http://example.com/v1/media/assets/abc123",
		"http.response.status_code":  "404",
		"user_agent.original":        "probe/1.0 (Bearer [REDACTED])",
		"http.request.header.accept": `["application/json"]`,
	} {
		if got, _ := findAttribute(server.Attributes, key); got.String() != want {
			t.Errorf("exported server span %s = %q, want %q", key, got.String(), want)
		}
	}
	// "GET", or "GET /v1/media/assets/{id}" once the router reports matched patterns to otelhttp.
	if !strings.HasPrefix(server.Name, "GET") {
		t.Errorf("server span name = %q", server.Name)
	}
	if server.Status.Code != codes.Error || server.Status.Description != "" {
		t.Errorf("server span status = %+v, want an error code without description", server.Status)
	}
	if len(server.Events) != 1 || server.Events[0].Name != "exception" {
		t.Fatalf("server span events = %+v, want one exception event", server.Events)
	}
	if got := emitted(server.Events[0].Attributes); !reflect.DeepEqual(got, map[string]string{"exception.type": "*fmt.wrapError"}) {
		t.Errorf("exception event attributes = %v, want only the error type", got)
	}
	if got := server.SpanContext.TraceID().String(); got != incomingTraceID {
		t.Errorf("trace ID = %s, want the incoming %s", got, incomingTraceID)
	}
	if got := server.Parent.SpanID().String(); got != incomingSpanID || !server.Parent.IsRemote() {
		t.Errorf("parent = %s (remote %v), want the incoming remote %s", got, server.Parent.IsRemote(), incomingSpanID)
	}

	client := spanByKind(t, spans, trace.SpanKindClient)
	if client.Name != "GET https://r2.example.test/bucket/key" {
		t.Errorf("client span name = %q", client.Name)
	}
	if got, _ := findAttribute(client.Attributes, "url.full"); got.AsString() != "https://r2.example.test/bucket/key" {
		t.Errorf("client span url.full = %q", got.AsString())
	}
	if client.Parent.SpanID() != server.SpanContext.SpanID() {
		t.Error("client span lost its parent")
	}
}

func TestRedactingExporterReturnsViewsWithoutModifyingTheOriginal(t *testing.T) {
	traceState, err := trace.ParseTraceState("vendor=client-secret")
	if err != nil {
		t.Fatal(err)
	}
	newContext := func(spanID byte, remote bool) trace.SpanContext {
		return trace.NewSpanContext(trace.SpanContextConfig{
			TraceID:    trace.TraceID{1, 2, 3},
			SpanID:     trace.SpanID{spanID},
			TraceFlags: trace.FlagsSampled,
			TraceState: traceState,
			Remote:     remote,
		})
	}
	res := resource.NewSchemaless(attribute.String("service.name", "media-service"))
	start := time.Unix(1_700_000_000, 0)
	original := tracetest.SpanStub{
		Name:        "GET /v1/media/assets?token=name-secret",
		SpanContext: newContext(1, false),
		Parent:      newContext(2, true),
		SpanKind:    trace.SpanKindServer,
		StartTime:   start,
		EndTime:     start.Add(time.Second),
		Attributes: []attribute.KeyValue{
			attribute.String("client.address", "203.0.113.7"),
			attribute.String("http.request.method", "GET"),
		},
		Events: []sdktrace.Event{{
			Name: "exception",
			Time: start,
			Attributes: []attribute.KeyValue{
				attribute.String("exception.type", "*errors.errorString"),
				attribute.String("exception.message", "message-secret"),
			},
		}, {
			Name:                  "retry https://u:event-userinfo-secret@r2.example.test/k?sig=event-query-secret Bearer event-bearer-secret",
			Time:                  start,
			DroppedAttributeCount: 6,
		}},
		Links: []sdktrace.Link{{
			SpanContext:           newContext(3, true),
			Attributes:            []attribute.KeyValue{attribute.String("auth.token", "link-secret"), attribute.String("link.kind", "follows")},
			DroppedAttributeCount: 1,
		}},
		Status:               sdktrace.Status{Code: codes.Error, Description: "failed for status-secret"},
		DroppedAttributes:    2,
		DroppedEvents:        3,
		DroppedLinks:         4,
		ChildSpanCount:       5,
		Resource:             res,
		InstrumentationScope: instrumentation.Scope{Name: "otelhttp", Version: "test"},
	}.Snapshot()
	before := dumpSpan(tracetest.SpanStubFromReadOnlySpan(original))

	inner := &fakeExporter{}
	err = NewRedactingExporter(inner).ExportSpans(context.Background(), []sdktrace.ReadOnlySpan{original})
	if err != nil {
		t.Fatalf("ExportSpans: %v", err)
	}
	if len(inner.exported) != 1 || len(inner.exported[0]) != 1 {
		t.Fatalf("wrapped exporter received %v", inner.exported)
	}
	view := inner.exported[0][0]

	if after := dumpSpan(tracetest.SpanStubFromReadOnlySpan(original)); after != before {
		t.Fatalf("the original span changed:\nbefore:\n%s\nafter:\n%s", before, after)
	}

	// Redacted methods.
	if view.Name() != "GET /v1/media/assets" {
		t.Errorf("Name() = %q", view.Name())
	}
	for name, pair := range map[string][2]trace.SpanContext{
		"SpanContext": {view.SpanContext(), original.SpanContext()},
		"Parent":      {view.Parent(), original.Parent()},
		"Link":        {view.Links()[0].SpanContext, original.Links()[0].SpanContext},
	} {
		redacted, source := pair[0], pair[1]
		if redacted.TraceState().Len() != 0 {
			t.Errorf("%s kept the trace state", name)
		}
		if !redacted.Equal(source.WithTraceState(trace.TraceState{})) {
			t.Errorf("%s changed more than the trace state: %+v", name, redacted)
		}
	}
	if got := emitted(view.Attributes()); !reflect.DeepEqual(got, map[string]string{"http.request.method": "GET"}) {
		t.Errorf("Attributes() = %v", got)
	}
	if ev := view.Events(); len(ev) != 2 || ev[0].Name != "exception" || !ev[0].Time.Equal(start) ||
		!reflect.DeepEqual(emitted(ev[0].Attributes), map[string]string{"exception.type": "*errors.errorString"}) ||
		ev[1].Name != "retry https://r2.example.test/k Bearer [REDACTED]" || ev[1].DroppedAttributeCount != 6 {
		t.Errorf("Events() = %+v", ev)
	}
	if links := view.Links(); !reflect.DeepEqual(emitted(links[0].Attributes), map[string]string{"link.kind": "follows"}) ||
		links[0].DroppedAttributeCount != 1 {
		t.Errorf("Links() = %+v", links)
	}
	if view.Status() != (sdktrace.Status{Code: codes.Error}) {
		t.Errorf("Status() = %+v", view.Status())
	}

	// Methods passed through to the original span.
	if view.Resource() != res {
		t.Error("Resource() is not the original resource")
	}
	if view.SpanKind() != trace.SpanKindServer || !view.StartTime().Equal(start) || !view.EndTime().Equal(start.Add(time.Second)) {
		t.Errorf("kind or timestamps changed: %v %v %v", view.SpanKind(), view.StartTime(), view.EndTime())
	}
	if view.DroppedAttributes() != 2 || view.DroppedEvents() != 3 || view.DroppedLinks() != 4 || view.ChildSpanCount() != 5 {
		t.Error("dropped or child counts changed")
	}
	if !reflect.DeepEqual(view.InstrumentationScope(), original.InstrumentationScope()) {
		t.Errorf("InstrumentationScope() = %+v", view.InstrumentationScope())
	}
}

func TestRedactedSpanKnowsEveryReadOnlySpanMethod(t *testing.T) {
	// redactedSpan embeds sdktrace.ReadOnlySpan, so a method that a later SDK release adds to the
	// interface would pass the original span's data through unredacted. This test fails on such an
	// upgrade, so that the new method gets reviewed, and overridden if it can carry span data.
	known := map[string]string{
		"Name":                   "redacted",
		"SpanContext":            "redacted",
		"Parent":                 "redacted",
		"Attributes":             "redacted",
		"Links":                  "redacted",
		"Events":                 "redacted",
		"Status":                 "redacted",
		"SpanKind":               "passed through",
		"StartTime":              "passed through",
		"EndTime":                "passed through",
		"InstrumentationScope":   "passed through",
		"InstrumentationLibrary": "passed through",
		"Resource":               "passed through",
		"DroppedAttributes":      "passed through",
		"DroppedLinks":           "passed through",
		"DroppedEvents":          "passed through",
		"ChildSpanCount":         "passed through",
		"private":                "passed through", // unexported; it carries no data
	}
	iface := reflect.TypeFor[sdktrace.ReadOnlySpan]()
	seen := make(map[string]bool, iface.NumMethod())
	for i := range iface.NumMethod() {
		name := iface.Method(i).Name
		seen[name] = true
		if _, ok := known[name]; !ok {
			t.Errorf("sdktrace.ReadOnlySpan has a new method %s: override it in redactedSpan if it can carry span data, then add it here", name)
		}
	}
	for name := range known {
		if !seen[name] {
			t.Errorf("sdktrace.ReadOnlySpan no longer has %s; update this list", name)
		}
	}
}

func TestRedactingExporterForwardsResultsAndShutdown(t *testing.T) {
	exportErr := errors.New("export failed")
	shutdownErr := errors.New("shutdown failed")
	inner := &fakeExporter{exportErr: exportErr, shutdownErr: shutdownErr}
	exporter := NewRedactingExporter(inner)

	span := tracetest.SpanStub{Name: "GET"}.Snapshot()
	if err := exporter.ExportSpans(context.Background(), []sdktrace.ReadOnlySpan{span}); !errors.Is(err, exportErr) {
		t.Errorf("ExportSpans error = %v, want %v", err, exportErr)
	}
	if err := exporter.ExportSpans(context.Background(), nil); !errors.Is(err, exportErr) {
		t.Errorf("ExportSpans(nil) error = %v, want %v", err, exportErr)
	}
	if err := exporter.Shutdown(context.Background()); !errors.Is(err, shutdownErr) {
		t.Errorf("Shutdown error = %v, want %v", err, shutdownErr)
	}
	if inner.shutdowns != 1 || len(inner.exported) != 2 {
		t.Errorf("wrapped exporter saw %d exports and %d shutdowns", len(inner.exported), inner.shutdowns)
	}
}

func TestRedactingExporterExportsNothingWhenRedactionFails(t *testing.T) {
	inner := &fakeExporter{}
	spans := []sdktrace.ReadOnlySpan{
		tracetest.SpanStub{Name: "GET"}.Snapshot(),
		panickingSpan{tracetest.SpanStub{Name: "POST"}.Snapshot()},
	}
	err := NewRedactingExporter(inner).ExportSpans(context.Background(), spans)
	if !errors.Is(err, errRedactionFailed) {
		t.Fatalf("ExportSpans error = %v, want %v", err, errRedactionFailed)
	}
	if strings.Contains(err.Error(), "203.0.113.7") {
		t.Error("the error leaks the panic value")
	}
	if len(inner.exported) != 0 {
		t.Error("spans were exported although redaction failed")
	}
}

type fakeExporter struct {
	exported    [][]sdktrace.ReadOnlySpan
	shutdowns   int
	exportErr   error
	shutdownErr error
}

func (f *fakeExporter) ExportSpans(_ context.Context, spans []sdktrace.ReadOnlySpan) error {
	f.exported = append(f.exported, spans)
	return f.exportErr
}

func (f *fakeExporter) Shutdown(context.Context) error {
	f.shutdowns++
	return f.shutdownErr
}

// panickingSpan stands in for a span whose data cannot be read.
type panickingSpan struct {
	sdktrace.ReadOnlySpan
}

func (panickingSpan) Attributes() []attribute.KeyValue {
	panic("attributes unavailable for 203.0.113.7")
}
