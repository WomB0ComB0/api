package telemetry

import (
	"regexp"
	"strings"

	"go.opentelemetry.io/otel/attribute"
)

// This file holds the redaction policy applied to every exported span. It mirrors the policy of the
// core service's redacting exporter, adapted to the attributes otelhttp and the Go SDK record.

const (
	requestHeaderPrefix  = "http.request.header."
	responseHeaderPrefix = "http.response.header."

	redactedMarker  = "[REDACTED]"
	truncatedMarker = "[TRUNCATED]"

	// maxStringValueLength is the longest string value, in characters, that is exported. Several kept
	// values (user agent, URL path, server address) are chosen by the client, so this bounds both the
	// redaction work and the exported size per value.
	maxStringValueLength = 2048

	jwtMarker = "eyJ"

	// patternSpace holds exactly the characters RE2's \s matches. absoluteURLPattern ends a URL at
	// these characters and no others, so truncation cuts only at them.
	patternSpace = " \t\n\f\r"

	// javaScriptSpace is the character class JavaScript's \s matches, which the core service's
	// patterns use: RE2's \s matches ASCII whitespace only.
	javaScriptSpace = `[\t\n\v\f\r\x{feff}\p{Z}]`
)

// allowedRequestHeaders lists the request headers that may be exported. Every other
// http.request.header.* attribute is dropped.
var allowedRequestHeaders = map[string]struct{}{
	"accept":         {},
	"content-length": {},
	"content-type":   {},
	"x-request-id":   {},
}

// allowedResponseHeaders lists the response headers that may be exported. Every other
// http.response.header.* attribute is dropped.
var allowedResponseHeaders = map[string]struct{}{
	"cache-control":       {},
	"content-length":      {},
	"content-type":        {},
	"ratelimit-limit":     {},
	"ratelimit-policy":    {},
	"ratelimit-remaining": {},
	"ratelimit-reset":     {},
	"retry-after":         {},
	"x-request-id":        {},
}

// droppedAttributes are always dropped. Keys are compared in lower case.
//   - request/response bodies and cookies (credentials, tokens, personal data)
//   - the raw query string (tokens can arrive as query parameters)
//   - client network addresses, host names and ports, under the current and the older semantic
//     conventions (personal data; otelhttp copies the first X-Forwarded-For entry into
//     client.address verbatim). This service only records server spans, so net.peer.name names the
//     client, never an upstream host.
//   - free-text error messages and stack traces, which can echo request input
var droppedAttributes = map[string]struct{}{
	"http.request.body":     {},
	"http.response.body":    {},
	"http.request.cookie":   {},
	"url.query":             {},
	"client.address":        {},
	"client.port":           {},
	"client.socket.address": {},
	"client.socket.port":    {},
	"network.peer.address":  {},
	"network.peer.port":     {},
	"http.client_ip":        {},
	"net.peer.ip":           {},
	"net.peer.name":         {},
	"net.peer.port":         {},
	"net.sock.peer.addr":    {},
	"net.sock.peer.name":    {},
	"net.sock.peer.port":    {},
	"exception.message":     {},
	"exception.stacktrace":  {},
	"error.message":         {},
	"error.stack":           {},
}

// urlAttributes hold a URL or request target whose query string and fragment must not be exported.
// Keys are compared in lower case.
var urlAttributes = map[string]struct{}{
	"url.full":     {},
	"url.original": {},
	"url.path":     {},
	"http.url":     {},
	"http.target":  {},
}

// errorTypeAttributes must hold an error type name or code; any other value is dropped. Keys are
// compared in lower case.
var errorTypeAttributes = map[string]struct{}{
	"exception.type": {},
	"error.type":     {},
}

// Every pattern below is compiled by Go's RE2-based regexp package, which matches in time linear in
// the input length, so no client-controlled value can make redaction slow.
var (
	// sensitiveKeyPattern matches attribute names that suggest a credential, wherever they appear
	// (including nested map keys).
	sensitiveKeyPattern = regexp.MustCompile(`(?i)authorization|cookie|passw(?:or)?d|secret|token|api[-_.]?key|session|credential`)

	// errorTypePattern accepts error type names such as "*fmt.wrapError" or "pkg.Err[T]". Unlike the
	// core service's pattern it allows '*', '[' and ']', which Go type names contain.
	errorTypePattern = regexp.MustCompile(`^[\w$.:*\[\]/-]{1,128}$`)

	// fixedStatusDescriptionPattern matches the only status description otelhttp sets itself.
	fixedStatusDescriptionPattern = regexp.MustCompile(`^Invalid HTTP status code -?\d{1,10}$`)

	// absoluteURLPattern matches a URL with any scheme, including one glued to a preceding word
	// ("probe_https://…"). Leftmost-first matching starts it at the beginning of the scheme run. A
	// URL ends only at ASCII whitespace (RE2's \s), unlike in the core service, so userinfo and
	// query strings that contain other whitespace are still removed whole; cutAtLimit cuts at the
	// same characters.
	absoluteURLPattern = regexp.MustCompile(`(?i)([a-z\d+.\-]*://)(?:[^\s/?#@]*@)?([^\s?#]*)(?:[?#]\S*)?`)

	// authSchemePattern finds Bearer and Basic credentials that do not follow an ASCII letter or
	// digit, without their '=' padding; see maskAuthSchemes. It follows the core service's
	// JavaScript pattern: letters are matched in ASCII only (RE2's (?i) also folds U+017F and U+212A
	// into [a-z]), and any JavaScript \s character separates scheme and credential.
	authSchemePattern = regexp.MustCompile(`(^|[^a-zA-Z\d])([Bb][Ee][Aa][Rr][Ee][Rr]|[Bb][Aa][Ss][Ii][Cc])` +
		javaScriptSpace + `+[\w\-.~+/]+`)

	apiKeyPattern = regexp.MustCompile(`mk_live_[\w-]+`)

	// tokenRunPattern matches runs of the characters a JWT (and any word glued to it) is made of.
	tokenRunPattern = regexp.MustCompile(`[\w.-]+`)
)

func stripQueryAndFragment(value string) string {
	if cut := strings.IndexAny(value, "?#"); cut != -1 {
		return value[:cut]
	}
	return value
}

// cutAtLimit returns value cut to at most maxStringValueLength characters, and whether anything was
// cut. The word that crosses the limit is dropped whole, so a URL or token cut in half cannot
// survive in a form the masking no longer recognises. Words end at patternSpace characters, the
// same characters that end a URL for absoluteURLPattern: a cut at any other whitespace (U+00A0, say)
// could split a URL's userinfo from the '@' that marks it.
func cutAtLimit(value string) (string, bool) {
	if len(value) <= maxStringValueLength {
		return value, false // no more bytes than the limit means no more characters either
	}
	limit := runeOffset(value, maxStringValueLength)
	if limit == len(value) {
		return value, false
	}
	if strings.IndexByte(patternSpace, value[limit]) != -1 {
		return value[:limit], true
	}
	// patternSpace is ASCII, and ASCII bytes never occur inside a multi-byte UTF-8 sequence, so the
	// cut always falls on a character boundary. With no separator at all, nothing is kept.
	return value[:strings.LastIndexAny(value[:limit], patternSpace)+1], true
}

// runeOffset returns the byte offset of the n-th character of s, or len(s) when s is shorter.
func runeOffset(s string, n int) int {
	count := 0
	for offset := range s {
		if count == n {
			return offset
		}
		count++
	}
	return len(s)
}

// containsJWT reports whether a run of [\w.-] characters contains "eyJ…" followed by two
// dot-separated segments.
func containsJWT(run string) bool {
	segments := strings.Split(run, ".")
	for i := 0; i+2 < len(segments); i++ {
		at := strings.Index(segments[i], jwtMarker)
		if at != -1 && at+len(jwtMarker) < len(segments[i]) && segments[i+1] != "" {
			return true
		}
	}
	return false
}

// maskJWTs replaces every character run that contains a JWT, including any word glued to the token.
func maskJWTs(value string) string {
	if !strings.Contains(value, jwtMarker) {
		return value
	}
	return tokenRunPattern.ReplaceAllStringFunc(value, func(run string) string {
		if containsJWT(run) {
			return redactedMarker
		}
		return run
	})
}

// maskAuthSchemes replaces every Bearer or Basic credential, with its '=' padding, by the scheme name
// and a marker, exactly as the core service's /(?<![a-z\d])(Bearer|Basic)\s+[\w\-.~+/]+=*/gi does.
//
// RE2 has no lookbehind, so authSchemePattern consumes the character before the scheme instead.
// That character is never part of an earlier match: a match ends where the credential characters
// stop, and the character after them is not an ASCII letter, so it cannot start a scheme. This
// only holds because the pattern leaves out the padding: a scheme can follow '=' directly ("Basic
// dXNlcjpwYXNz=Bearer …"), and a match that took the '=' would hide the credential after it. The
// padding is skipped here instead, after the matches are found.
func maskAuthSchemes(value string) string {
	matches := authSchemePattern.FindAllStringSubmatchIndex(value, -1)
	if matches == nil {
		return value
	}
	var b strings.Builder
	b.Grow(len(value))
	last := 0 // end of the text already written or skipped
	for _, m := range matches {
		schemeStart, schemeEnd := m[4], m[5]
		// A scheme cannot start inside the previous match's padding, so schemeStart >= last; at worst
		// the character before it, consumed as this match's first character, is the padding's last '='.
		b.WriteString(value[last:schemeStart])
		b.WriteString(value[schemeStart:schemeEnd])
		b.WriteString(" " + redactedMarker)
		last = m[1]
		for last < len(value) && value[last] == '=' {
			last++
		}
	}
	b.WriteString(value[last:])
	return b.String()
}

// maskCredentials removes userinfo, query and fragment from embedded URLs and masks
// credential-shaped substrings (Bearer/Basic credentials, API keys, JWTs). It takes time linear in
// the length of value.
func maskCredentials(value string) string {
	value = absoluteURLPattern.ReplaceAllString(value, "${1}${2}")
	value = maskAuthSchemes(value)
	value = apiKeyPattern.ReplaceAllLiteralString(value, redactedMarker)
	return maskJWTs(value)
}

// scrubString caps value at maxStringValueLength characters, plus a marker when anything was cut,
// and masks credentials in what is kept. It cuts before masking, which bounds the masking work, and
// again after, because a marker can be longer than the credential it replaces. The second cut only
// removes text, so it cannot expose anything.
func scrubString(value string) string {
	head, cut := cutAtLimit(value)
	head, cutAgain := cutAtLimit(maskCredentials(head))
	if cut || cutAgain {
		return head + truncatedMarker
	}
	return head
}

// redactSpanName strips the query string and fragment from a span name and masks credentials in it.
func redactSpanName(name string) string {
	return scrubString(stripQueryAndFragment(name))
}

// redactStatusDescription keeps only empty and fixed, instrumentation-set descriptions. Free-text
// descriptions usually come from err.Error(), which can echo request input.
func redactStatusDescription(description string) string {
	if description == "" || fixedStatusDescriptionPattern.MatchString(description) {
		return description
	}
	return ""
}

// isAttributeKeyAllowed reports whether an attribute with the given lower-case key may be exported.
func isAttributeKeyAllowed(key string) bool {
	if _, dropped := droppedAttributes[key]; dropped {
		return false
	}
	if name, ok := strings.CutPrefix(key, requestHeaderPrefix); ok {
		_, allowed := allowedRequestHeaders[name]
		return allowed
	}
	if name, ok := strings.CutPrefix(key, responseHeaderPrefix); ok {
		_, allowed := allowedResponseHeaders[name]
		return allowed
	}
	return !sensitiveKeyPattern.MatchString(key)
}

// redactString returns the exportable form of a string attribute value, or false to drop it. key is
// the attribute's lower-case key.
func redactString(key, value string) (string, bool) {
	if _, isErrorType := errorTypeAttributes[key]; isErrorType {
		// A credential-shaped value (an mk_live_ key, a short JWT) can also look like a type name.
		// Masking would leave a useless name, so such a value is dropped. The anchored pattern runs
		// first: it rejects long values early and so bounds the masking work.
		return value, errorTypePattern.MatchString(value) && maskCredentials(value) == value
	}
	if _, isURL := urlAttributes[key]; isURL {
		value = stripQueryAndFragment(value)
	}
	return scrubString(value), true
}

// redactValue returns the exportable form of an attribute value, or false to drop it. key is the
// attribute's lower-case key.
func redactValue(key string, value attribute.Value) (attribute.Value, bool) {
	switch value.Type() {
	case attribute.EMPTY, attribute.BOOL, attribute.INT64, attribute.FLOAT64,
		attribute.BOOLSLICE, attribute.INT64SLICE, attribute.FLOAT64SLICE:
		return value, true
	case attribute.STRING:
		safe, ok := redactString(key, value.AsString())
		return attribute.StringValue(safe), ok
	case attribute.STRINGSLICE:
		items := value.AsStringSlice()
		safe := make([]string, 0, len(items))
		for _, item := range items {
			if s, ok := redactString(key, item); ok {
				safe = append(safe, s)
			}
		}
		return attribute.StringSliceValue(safe), true
	case attribute.SLICE:
		items := value.AsSlice()
		safe := make([]attribute.Value, 0, len(items))
		for _, item := range items {
			if v, ok := redactValue(key, item); ok {
				safe = append(safe, v)
			}
		}
		return attribute.SliceValue(safe...), true
	case attribute.MAP:
		return attribute.MapValue(redactAttributes(value.AsMap())...), true
	default:
		// Binary payloads and value types added after this was written cannot be inspected.
		return attribute.Value{}, false
	}
}

// redactAttributes returns a new attribute list without credential-bearing and personal attributes.
// Keys are matched case-insensitively and exported unchanged. The input slice is not modified.
func redactAttributes(attributes []attribute.KeyValue) []attribute.KeyValue {
	if len(attributes) == 0 {
		return nil
	}
	safe := make([]attribute.KeyValue, 0, len(attributes))
	for _, kv := range attributes {
		key := strings.ToLower(string(kv.Key))
		if !isAttributeKeyAllowed(key) {
			continue
		}
		if value, ok := redactValue(key, kv.Value); ok {
			safe = append(safe, attribute.KeyValue{Key: kv.Key, Value: value})
		}
	}
	return safe
}
