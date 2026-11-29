package middleware

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/golang-jwt/jwt/v5"
)

func TestJWTAuthMiddleware(t *testing.T) {
	secret := "test-jwt-secret-with-at-least-32-bytes!"
	mw := JWTAuth(secret)

	var gotUserID, gotRole string
	handler := mw(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotUserID = GetUserID(r.Context())
		gotRole = GetUserRole(r.Context())
		w.WriteHeader(http.StatusOK)
	}))

	rec := httptest.NewRecorder()
	req := httptest.NewRequest(http.MethodGet, "/test", nil)
	handler.ServeHTTP(rec, req)
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("expected 401, got %d", rec.Code)
	}

	token := jwt.NewWithClaims(jwt.SigningMethodHS256, jwt.MapClaims{
		"sub":  "user-123",
		"role": "admin",
		"exp":  time.Now().Add(time.Hour).Unix(),
	})
	signed, err := token.SignedString([]byte(secret))
	if err != nil {
		t.Fatalf("failed to sign token: %v", err)
	}

	rec = httptest.NewRecorder()
	req = httptest.NewRequest(http.MethodGet, "/test", nil)
	req.Header.Set("Authorization", "Bearer "+signed)
	handler.ServeHTTP(rec, req)
	if rec.Code != http.StatusOK {
		t.Fatalf("expected 200, got %d", rec.Code)
	}
	if gotUserID != "user-123" || gotRole != "admin" {
		t.Fatalf("unexpected context values: user=%q role=%q", gotUserID, gotRole)
	}

	badSigned, _ := token.SignedString([]byte("wrong-secret"))
	rec = httptest.NewRecorder()
	req = httptest.NewRequest(http.MethodGet, "/test", nil)
	req.Header.Set("Authorization", "Bearer "+badSigned)
	handler.ServeHTTP(rec, req)
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("expected 401 for bad signature, got %d", rec.Code)
	}

	// Token without exp claim must be rejected (WithExpirationRequired)
	noExp := jwt.NewWithClaims(jwt.SigningMethodHS256, jwt.MapClaims{
		"sub":  "user-123",
		"role": "user",
	})
	noExpSigned, _ := noExp.SignedString([]byte(secret))
	rec = httptest.NewRecorder()
	req = httptest.NewRequest(http.MethodGet, "/test", nil)
	req.Header.Set("Authorization", "Bearer "+noExpSigned)
	handler.ServeHTTP(rec, req)
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("expected 401 for token missing exp, got %d", rec.Code)
	}

	// Token with path traversal in sub claim must be rejected
	badSub := jwt.NewWithClaims(jwt.SigningMethodHS256, jwt.MapClaims{
		"sub":  "../other-user",
		"role": "user",
		"exp":  time.Now().Add(time.Hour).Unix(),
	})
	badSubSigned, _ := badSub.SignedString([]byte(secret))
	rec = httptest.NewRecorder()
	req = httptest.NewRequest(http.MethodGet, "/test", nil)
	req.Header.Set("Authorization", "Bearer "+badSubSigned)
	handler.ServeHTTP(rec, req)
	if rec.Code != http.StatusUnauthorized {
		t.Fatalf("expected 401 for traversal sub claim, got %d", rec.Code)
	}
}

func TestJWTAuthRoleClaim(t *testing.T) {
	secret := strings.Repeat("k", 40) // built at runtime; not a real credential
	var gotRole string
	handler := JWTAuth(secret)(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		gotRole = GetUserRole(r.Context())
		w.WriteHeader(http.StatusOK)
	}))

	for _, tc := range []struct {
		name string
		role any
		want string
	}{
		{"admin", "admin", "admin"},
		{"user", "user", "user"},
		{"custom role passes through for allowlists", "editor", "editor"},
		{"missing role", nil, "user"},
		{"non-string role", 7, "user"},
		{"uppercase is not normalized into admin", "Admin", "user"},
		{"whitespace", " admin", "user"},
		{"unsafe characters", "admin;drop", "user"},
		{"too long", strings.Repeat("a", 33), "user"},
	} {
		claims := jwt.MapClaims{"sub": "user-123", "exp": time.Now().Add(time.Hour).Unix()}
		if tc.role != nil {
			claims["role"] = tc.role
		}
		signed, err := jwt.NewWithClaims(jwt.SigningMethodHS256, claims).SignedString([]byte(secret))
		if err != nil {
			t.Fatalf("%s: sign: %v", tc.name, err)
		}
		gotRole = ""
		req := httptest.NewRequest(http.MethodGet, "/test", nil)
		req.Header.Set("Authorization", "Bearer "+signed)
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, req)
		if rec.Code != http.StatusOK || gotRole != tc.want {
			t.Fatalf("%s: expected 200 with role %q, got %d role %q", tc.name, tc.want, rec.Code, gotRole)
		}
	}
}
