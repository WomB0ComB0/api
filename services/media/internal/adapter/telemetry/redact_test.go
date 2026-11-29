package telemetry

import (
	"encoding/base64"
	"math/rand/v2"
	"reflect"
	"regexp"
	"strings"
	"testing"
	"time"
	"unicode/utf8"

	"go.opentelemetry.io/otel/attribute"
)

// jwtPart base64url-encodes one segment of a test token.
func jwtPart(segment string) string { return base64.RawURLEncoding.EncodeToString([]byte(segment)) }

// The test tokens are assembled at runtime so that no token-shaped literal sits in the source
// (secret scanners flag those). Neither is signed by any real key.
var (
	// fakeJWT is a syntactically valid, unsigned test token ({"alg":"HS256"}.{"sub":"test"}.signature).
	fakeJWT = jwtPart(`{"alg":"HS256"}`) + "." + jwtPart(`{"sub":"test"}`) + "." + jwtPart("signature")
	// fakeUnsignedJWT is an alg=none token whose signature segment is empty.
	fakeUnsignedJWT = jwtPart(`{"alg":"none"}`) + "." + jwtPart(`{"sub":"test"}`) + "."
)

// emitted renders attributes as key -> Value.String() so tests can compare whole attribute sets.
func emitted(attributes []attribute.KeyValue) map[string]string {
	out := make(map[string]string, len(attributes))
	for _, kv := range attributes {
		out[string(kv.Key)] = kv.Value.String()
	}
	return out
}

func TestMaskCredentials(t *testing.T) {
	cases := []struct {
		name string
		in   string
		want string
	}{
		{"url glued to a word", "probe_https://u:glued-userinfo-secret@h.example.test/x?token=glued-query-secret", "probe_https://h.example.test/x"},
		{"url after a dash", "-https://u:dash-secret@h.example.test/#frag-secret", "-https://h.example.test/"},
		{"url after a digit", "1wss://h.example.test/live?sig=digit-secret", "1wss://h.example.test/live"},
		{"url in text", "fetch https://r2.example.test/b/k?X-Amz-Signature=sig-secret failed", "fetch https://r2.example.test/b/k failed"},
		{"jwt glued to a word", "req_" + fakeJWT, redactedMarker},
		{"jwt with trailing segment", "trace " + fakeJWT + ".extra end", "trace [REDACTED] end"},
		{"api key glued to a word", "key_mk_live_glued_key_secret_0000", "key_[REDACTED]"},
		{"bearer glued to a word", "auth_Bearer glued-bearer-secret", "auth_Bearer [REDACTED]"},
		{"bearer at start, lower case", "bearer lower-case-secret", "bearer [REDACTED]"},
		{"basic credentials", "Authorization: Basic " + base64.StdEncoding.EncodeToString([]byte("user:password")), "Authorization: Basic [REDACTED]"},
		{"bearer inside a word is not a scheme", "xBearer not-a-credential", "xBearer not-a-credential"},
		{"credential glued to padding", "Basic dXNlcjpwYXNz=Bearer padding-glued-secret", "Basic [REDACTED]Bearer [REDACTED]"},
		{"credential glued to double padding", "Bearer a==Bearer double-padding-secret", "Bearer [REDACTED]Bearer [REDACTED]"},
		{"scheme inside a credential glued to padding", "Basic a=Bearer y/Basic Bearer nested-secret", "Basic [REDACTED]Bearer [REDACTED] Bearer [REDACTED]"},
		{"padding without a scheme after it", "Bearer abc=def", "Bearer [REDACTED]def"},
		{"bearer after a non-ASCII letter", "\u017fBearer folded-secret", "\u017fBearer [REDACTED]"},
		{"scheme spelled with a non-ASCII letter", "Ba\u017fic Bearer folded-scheme-secret", "Ba\u017fic Bearer [REDACTED]"},
		{"non-ASCII whitespace after the scheme", "Bearer\u00a0nbsp-secret", "Bearer [REDACTED]"},
		{"unsigned jwt", "token " + fakeUnsignedJWT + " end", "token [REDACTED] end"},
		{"ordinary text", "Mozilla/5.0 (X11; Linux x86_64) curl/8.11.1 eyJ a.b.c", "Mozilla/5.0 (X11; Linux x86_64) curl/8.11.1 eyJ a.b.c"},
		{"empty", "", ""},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			if got := maskCredentials(tc.in); got != tc.want {
				t.Fatalf("maskCredentials(%q) = %q, want %q", tc.in, got, tc.want)
			}
		})
	}
}

// javaScriptAuthScheme is the core service's /(?<![a-z\d])(Bearer|Basic)\s+[\w\-.~+/]+=*/gi without
// its lookbehind, anchored, with JavaScript's ASCII-only case folding and Unicode \s.
var javaScriptAuthScheme = regexp.MustCompile(`^([Bb][Ee][Aa][Rr][Ee][Rr]|[Bb][Aa][Ss][Ii][Cc])` +
	javaScriptSpace + `+[\w\-.~+/]+=*`)

// maskAuthSchemesLikeJavaScript replaces matches of the core service's pattern with "$1 [REDACTED]"
// the way JavaScript does: it tries every position in turn, and the lookbehind reads the original
// string, including characters an earlier match consumed. It is quadratic; inputs here are short.
func maskAuthSchemesLikeJavaScript(value string) string {
	var b strings.Builder
	for i := 0; i < len(value); {
		if i == 0 || !strings.ContainsRune("abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789", rune(value[i-1])) {
			if m := javaScriptAuthScheme.FindStringSubmatchIndex(value[i:]); m != nil {
				b.WriteString(value[i+m[2]:i+m[3]] + " " + redactedMarker)
				i += m[1]
				continue
			}
		}
		_, width := utf8.DecodeRuneInString(value[i:])
		b.WriteString(value[i : i+width])
		i += width
	}
	return b.String()
}

func TestMaskAuthSchemesMatchesTheCoreServicePattern(t *testing.T) {
	// Pieces that exercise the lookbehind, padding, case folding and whitespace differences between
	// RE2 and JavaScript, joined at random. The seed is fixed, so failures reproduce.
	pieces := []string{
		"Bearer", "Basic", "bearer", "BASIC", "Ba\u017fic", "\u017f", "\u212a", "x", "Z", "9", "_", "-", ".",
		"/", "~", "+", ":", "[", "]", "=", "==", " ", "  ", "\t", "\v", "\u00a0", "\u2028", "\u3000", "\u0085", "é",
	}
	random := rand.New(rand.NewPCG(1, 2))
	for range 20_000 {
		var b strings.Builder
		for n := random.IntN(18) + 1; n > 0; n-- {
			b.WriteString(pieces[random.IntN(len(pieces))])
		}
		value := b.String()
		if got, want := maskAuthSchemes(value), maskAuthSchemesLikeJavaScript(value); got != want {
			t.Fatalf("maskAuthSchemes(%q)\n got: %q\nwant: %q", value, got, want)
		}
	}
}

func TestRedactAttributesKeepsOnlySafeAttributes(t *testing.T) {
	in := []attribute.KeyValue{
		// Kept as they are.
		attribute.String("http.request.method", "GET"),
		attribute.Int("http.response.status_code", 404),
		attribute.String("url.scheme", "https"),
		attribute.String("http.route", "/v1/media/assets/{id}"),
		attribute.String("exception.type", "*fmt.wrapError"),
		attribute.String("error.type", "500"),
		attribute.StringSlice("http.request.header.Accept", []string{"application/json"}),
		attribute.StringSlice("http.request.header.x-request-id", []string{"req-1"}),
		attribute.StringSlice("http.response.header.ratelimit-remaining", []string{"19"}),
		attribute.StringSlice("http.response.header.retry-after", []string{"30"}),
		attribute.StringSlice("HTTP.REQUEST.HEADER.CONTENT-TYPE", []string{"image/png"}),
		// Kept without query string, fragment or userinfo.
		attribute.String("url.path", "/v1/media/assets/abc?token=path-query-secret"),
		attribute.String("url.full", "https://user:pw-secret@media.example.test/v1/media/assets?token=full-query-secret#frag-secret"),
		attribute.String("http.target", "/v1/media/assets?token=target-query-secret"),
		// Kept with credentials masked.
		attribute.String("user_agent.original", "probe/1.0 (Bearer ua-bearer-secret)"),
		// Dropped: client addresses and ports, current and legacy conventions.
		attribute.String("client.address", "203.0.113.7"),
		attribute.Int("client.port", 4711),
		attribute.String("network.peer.address", "192.0.2.1"),
		attribute.Int("network.peer.port", 1234),
		attribute.String("http.client_ip", "203.0.113.7"),
		attribute.String("net.peer.ip", "203.0.113.7"),
		attribute.Int("net.peer.port", 1234),
		attribute.String("net.sock.peer.addr", "203.0.113.7"),
		attribute.Int("net.sock.peer.port", 1234),
		attribute.String("client.socket.address", "203.0.113.7"),
		attribute.Int("client.socket.port", 4711),
		attribute.String("net.sock.peer.name", "client.example.test"),
		attribute.String("net.peer.name", "client.example.test"),
		// Dropped whatever the case of the key.
		attribute.String("Client.Address", "203.0.113.7"),
		attribute.String("NETWORK.PEER.ADDRESS", "203.0.113.7"),
		attribute.String("Net.Sock.Peer.Name", "client.example.test"),
		attribute.StringSlice("HTTP.REQUEST.HEADER.X-FORWARDED-FOR", []string{"203.0.113.7"}),
		attribute.StringSlice("Http.Response.Header.Set-Cookie", []string{"session=cookie-secret"}),
		// Dropped: query string, bodies, cookies, free-text errors.
		attribute.String("url.query", "token=query-secret"),
		attribute.String("http.request.body", "{\"password\":\"body-secret\"}"),
		attribute.String("http.response.body", "{\"email\":\"body-secret\"}"),
		attribute.String("http.request.cookie", "session=cookie-secret"),
		attribute.String("exception.message", "lookup query-secret failed"),
		attribute.String("exception.stacktrace", "goroutine 1 [running]: query-secret"),
		attribute.String("error.message", "query-secret"),
		attribute.String("error.stack", "at handler (query-secret)"),
		// Dropped: headers outside the allowlists.
		attribute.StringSlice("http.request.header.authorization", []string{"Bearer header-secret"}),
		attribute.StringSlice("http.request.header.cookie", []string{"session=cookie-secret"}),
		attribute.StringSlice("http.request.header.x-forwarded-for", []string{"203.0.113.7"}),
		attribute.StringSlice("http.response.header.set-cookie", []string{"session=cookie-secret"}),
		// Dropped: names that suggest a credential.
		attribute.String("app.api_key", "key-secret"),
		attribute.String("db.password", "pw-secret"),
		attribute.String("user.session_id", "session-secret"),
		attribute.String("auth.token", "token-secret"),
		attribute.String("aws.secret_access_key", "aws-secret"),
	}
	original := emitted(in)

	got := emitted(redactAttributes(in))
	want := map[string]string{
		"http.request.method":                      "GET",
		"http.response.status_code":                "404",
		"url.scheme":                               "https",
		"http.route":                               "/v1/media/assets/{id}",
		"exception.type":                           "*fmt.wrapError",
		"error.type":                               "500",
		"http.request.header.Accept":               `["application/json"]`,
		"http.request.header.x-request-id":         `["req-1"]`,
		"http.response.header.ratelimit-remaining": `["19"]`,
		"http.response.header.retry-after":         `["30"]`,
		"HTTP.REQUEST.HEADER.CONTENT-TYPE":         `["image/png"]`,
		"url.path":                                 "/v1/media/assets/abc",
		"url.full":                                 "https://media.example.test/v1/media/assets",
		"http.target":                              "/v1/media/assets",
		"user_agent.original":                      "probe/1.0 (Bearer [REDACTED])",
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("redactAttributes mismatch\n got: %v\nwant: %v", got, want)
	}
	if !reflect.DeepEqual(emitted(in), original) {
		t.Fatal("redactAttributes modified its input")
	}
}

func TestRedactAttributesMasksCredentialsInKeptValues(t *testing.T) {
	got := emitted(redactAttributes([]attribute.KeyValue{
		attribute.String("url.path", "/v1/media/files/mk_live_path_key_secret_000000"),
		attribute.String("http.request.header.x-request-id", fakeJWT),
		attribute.String("server.address", "Basic aG9zdC1zZWNyZXQ="),
	}))
	want := map[string]string{
		"url.path":                         "/v1/media/files/[REDACTED]",
		"http.request.header.x-request-id": redactedMarker,
		"server.address":                   "Basic [REDACTED]",
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("got %v, want %v", got, want)
	}
}

func TestRedactAttributesStripsQueryFromRelativeURLs(t *testing.T) {
	// absoluteURLPattern only finds URLs with a scheme, so a relative URL relies on the key alone.
	for _, key := range []string{"url.full", "url.original", "url.path", "http.url", "http.target", "URL.Original", "HTTP.TARGET"} {
		got := emitted(redactAttributes([]attribute.KeyValue{
			attribute.String(key, "/v1/media/assets/abc?token=relative-query-secret#frag-secret"),
		}))
		if got[key] != "/v1/media/assets/abc" {
			t.Errorf("%s = %q, want the path alone", key, got[key])
		}
	}
}

func TestRedactAttributesKeepsOnlyErrorTypeNames(t *testing.T) {
	cases := []struct {
		value string
		kept  bool
	}{
		{"*fmt.wrapError", true},
		{"*url.Error", true},
		{"apperr.Error[string]", true},
		{"context.deadlineExceededError", true},
		{"lookup failed for token-secret", false},
		{"", false},
		{strings.Repeat("a", 129), false},
		// Credential-shaped values that also look like type names.
		{fakeJWT, false},
		{fakeUnsignedJWT, false},
		{"mk_live_abcdef0123456789", false},
		{"pkg.mk_live_key_secret", false},
	}
	for _, key := range []string{"exception.type", "error.type", "Error.Type"} {
		for _, tc := range cases {
			got := redactAttributes([]attribute.KeyValue{attribute.String(key, tc.value)})
			if kept := len(got) == 1; kept != tc.kept {
				t.Errorf("%s %q: kept = %v, want %v", key, tc.value, kept, tc.kept)
			} else if kept && got[0].Value.AsString() != tc.value {
				t.Errorf("%s %q: exported as %q", key, tc.value, got[0].Value.AsString())
			}
		}
	}
}

func TestRedactAttributesHandlesEveryValueType(t *testing.T) {
	in := []attribute.KeyValue{
		{Key: "app.empty"},
		attribute.Bool("app.flag", true),
		attribute.Float64("app.ratio", 0.5),
		attribute.BoolSlice("app.flags", []bool{true, false}),
		attribute.Int64Slice("app.sizes", []int64{1, 2}),
		attribute.Float64Slice("app.ratios", []float64{0.25}),
		attribute.StringSlice("http.request.header.accept", []string{"text/html", "Bearer slice-secret"}),
		attribute.StringSlice("exception.type", []string{"*errors.errorString", "not a type name"}),
		attribute.Slice("app.notes", attribute.StringValue("see mk_live_nested_secret"), attribute.IntValue(7)),
		attribute.Map("app.request",
			attribute.String("route", "/v1/media/assets"),
			attribute.String("client.address", "203.0.113.7"),
			attribute.String("session_id", "map-session-secret"),
			attribute.String("url.full", "https://media.example.test/x?token=map-query-secret"),
		),
		attribute.ByteSlice("app.payload", []byte("binary-secret")),
	}
	got := emitted(redactAttributes(in))
	want := map[string]string{
		"app.empty":                  "",
		"app.flag":                   "true",
		"app.ratio":                  "0.5",
		"app.flags":                  attribute.BoolSliceValue([]bool{true, false}).String(),
		"app.sizes":                  "[1,2]",
		"app.ratios":                 "[0.25]",
		"http.request.header.accept": `["text/html","Bearer [REDACTED]"]`,
		"exception.type":             `["*errors.errorString"]`,
		"app.notes":                  attribute.SliceValue(attribute.StringValue("see [REDACTED]"), attribute.IntValue(7)).String(),
		"app.request": attribute.MapValue(
			attribute.String("route", "/v1/media/assets"),
			attribute.String("url.full", "https://media.example.test/x"),
		).String(),
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatalf("redactAttributes mismatch\n got: %v\nwant: %v", got, want)
	}
}

func TestTruncateCapsStringsAndDropsTheWordCrossingTheLimit(t *testing.T) {
	// The limit falls 30 characters into the last word.
	filler := strings.Repeat("w ", (maxStringValueLength-30)/2)
	got := emitted(redactAttributes([]attribute.KeyValue{
		// Cut just before the '@' that marks the userinfo, the URL would no longer look like it has any.
		attribute.String("user_agent.original", filler+"https://user:straddling-secret@h.example.test/x?q=straddling-query"),
		// Cut before its second dot, the JWT would no longer look like one.
		attribute.String("http.request.header.accept", filler+fakeJWT),
		// No whitespace at all: nothing before the limit can be kept.
		attribute.String("url.path", "/v1/media/assets/"+strings.Repeat("x", maxStringValueLength*4)),
		// The limit falls exactly on a word boundary, so the last full word is kept.
		attribute.String("http.request.header.content-type", strings.Repeat("a", maxStringValueLength)+" tail"),
		attribute.String("http.request.header.x-request-id", strings.Repeat("r", maxStringValueLength)),
	}))
	want := map[string]string{
		"user_agent.original":              filler + truncatedMarker,
		"http.request.header.accept":       filler + truncatedMarker,
		"url.path":                         truncatedMarker,
		"http.request.header.content-type": strings.Repeat("a", maxStringValueLength) + truncatedMarker,
		"http.request.header.x-request-id": strings.Repeat("r", maxStringValueLength),
	}
	if !reflect.DeepEqual(got, want) {
		t.Fatal("truncated attributes do not match")
	}

	if got := redactSpanName("GET /v1/media/assets/" + strings.Repeat("y", maxStringValueLength*2)); got != "GET "+truncatedMarker {
		t.Fatalf("span name = %q", got)
	}
	if got := scrubString("note " + strings.Repeat("z", maxStringValueLength*2)); got != "note "+truncatedMarker {
		t.Fatalf("event name = %q", got)
	}
}

func TestTruncateCountsCharactersNotBytes(t *testing.T) {
	exact := strings.Repeat("é", maxStringValueLength)
	if got := scrubString(exact); got != exact {
		t.Fatal("a value of exactly the limit in multi-byte characters was truncated")
	}
	if got := scrubString(exact + "é"); got != truncatedMarker {
		t.Fatalf("scrubString(limit+1 multi-byte characters) = %q", got)
	}
	// Multi-byte characters before the separator are kept whole, and the result stays valid UTF-8.
	head := strings.Repeat("é", maxStringValueLength-8) + " "
	got := scrubString(head + strings.Repeat("é", 20))
	if got != head+truncatedMarker || !utf8.ValidString(got) {
		t.Fatalf("scrubString split a multi-byte character: %q", got[len(got)-20:])
	}
}

func TestTruncateCutsOnlyWhereThePatternsEndAWord(t *testing.T) {
	// The masking patterns end a URL only at RE2's \s characters, so truncation must not cut at other
	// whitespace either. Cut at the U+00A0 inside this userinfo, the kept "https://user:" would no
	// longer have the '@' that marks it as userinfo, and "user:" would be exported.
	filler := strings.Repeat("w ", (maxStringValueLength-30)/2)
	for _, space := range []string{"\u00a0", "\u3000", "\u2028", "\v", "\u0085"} {
		value := filler + "https://user:" + space + "straddling-secret@h.example.test/x"
		if got := scrubString(value); got != filler+truncatedMarker {
			t.Errorf("separator %q: scrubString kept %q", space, got[len(filler):])
		}
	}
	// Untruncated, the same URL loses its whole userinfo.
	if got := scrubString("https://user:\u00a0secret@h.example.test/x"); got != "https://h.example.test/x" {
		t.Errorf("scrubString(URL with U+00A0 in its userinfo) = %q", got)
	}
	// Every RE2 \s character is a separator.
	for _, space := range []string{" ", "\t", "\n", "\f", "\r"} {
		head := strings.Repeat("a", maxStringValueLength-8) + space
		if got := scrubString(head + strings.Repeat("b", 20)); got != head+truncatedMarker {
			t.Errorf("separator %q was not used: %q", space, got[len(got)-20:])
		}
	}
}

func TestScrubStringCapsMaskedValues(t *testing.T) {
	// A marker can be longer than the credential it replaces, so the masked value is capped again.
	limit := maxStringValueLength + utf8.RuneCountInString(truncatedMarker)
	for name, value := range map[string]string{
		"short bearer credentials": strings.Repeat("Bearer a ", (maxStringValueLength-5)/9),
		"short jwt-shaped runs":    strings.Repeat("eyJa.b. ", maxStringValueLength/8),
		"short api keys":           strings.Repeat("mk_live_a ", maxStringValueLength/10),
	} {
		if utf8.RuneCountInString(value) > maxStringValueLength {
			t.Fatalf("%s: the input is already over the limit", name)
		}
		got := scrubString(value)
		if n := utf8.RuneCountInString(got); n > limit || !strings.HasSuffix(got, truncatedMarker) {
			t.Errorf("%s: %d characters, want at most %d ending in the marker", name, n, limit)
		}
		for _, leaked := range []string{"Bearer a", "eyJ", "mk_live_"} {
			if strings.Contains(got, leaked) {
				t.Errorf("%s: kept %q", name, leaked)
			}
		}
	}
}

func TestRedactStatusDescriptionKeepsOnlyFixedDescriptions(t *testing.T) {
	cases := map[string]string{
		"":                                 "",
		"Invalid HTTP status code 999":     "Invalid HTTP status code 999",
		"lookup failed for token-secret":   "",
		"Invalid HTTP status code 1; drop": "",
	}
	for in, want := range cases {
		if got := redactStatusDescription(in); got != want {
			t.Errorf("redactStatusDescription(%q) = %q, want %q", in, got, want)
		}
	}
}

func TestRedactionTakesLinearTime(t *testing.T) {
	if testing.Short() {
		t.Skip("timing test")
	}
	// Every exported string is truncated before any pattern runs, so a huge client-controlled value
	// costs one linear scan plus a bounded amount of pattern matching. RE2 matches in linear time;
	// maskJWTs and maskAuthSchemes contain hand-written loops, so they also run over a long value
	// directly. The shapes make a backtracking or rescanning matcher restart from every position.
	shapes := []string{
		"a.", "eyJ-", "-a", "eyJ.", "eyJa.b ", "eyJx.eyJx.", "x:// ", "Bearer ", "mk_live_ ", "_eyJ", "é ",
		"Bearer a=", "=Basic a", "Basic\u00a0", "a=", "=",
	}
	const hugeSize, longSize = 4 << 20, 128 << 10
	for _, shape := range shapes {
		huge := strings.Repeat(shape, hugeSize/len(shape)+1)[:hugeSize]
		started := time.Now()
		redactAttributes([]attribute.KeyValue{
			attribute.String("user_agent.original", huge),
			attribute.String("url.path", huge),
			attribute.String("exception.type", huge),
			attribute.StringSlice("http.request.header.accept", []string{huge, huge}),
		})
		redactSpanName(huge)
		maskJWTs(huge[:longSize])
		maskAuthSchemes(huge[:longSize])
		// This takes milliseconds, about a hundred under the race detector; anything quadratic in
		// these sizes needs at least 10^10 steps.
		if elapsed := time.Since(started); elapsed > 5*time.Second {
			t.Errorf("shape %q took %v", shape, elapsed)
		}
	}
}
