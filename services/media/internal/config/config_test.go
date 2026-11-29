package config

import (
	"reflect"
	"slices"
	"strings"
	"testing"
)

var configEnvKeys = []string{
	"GO_ENV", "JWT_SECRET", "SIGNING_SECRET", "CORS_ORIGINS", "MAX_UPLOAD_BYTES",
	"CLOUDFLARE_R2_ACCOUNT_ID", "R2_ACCOUNT_ID", "CLOUDFLARE_R2_ENDPOINT", "R2_ENDPOINT",
	"CLOUDFLARE_R2_ACCESS_KEY_ID", "R2_ACCESS_KEY_ID", "CLOUDFLARE_R2_SECRET_ACCESS_KEY", "R2_SECRET_ACCESS_KEY",
	"CLOUDFLARE_R2_BUCKET", "R2_BUCKET_NAME",
	"MEDIA_TRUSTED_ROLES", "MEDIA_ALLOW_UNTRUSTED_PRIVATE_UPLOADS",
	"MEDIA_UNTRUSTED_QUOTA_OBJECTS", "MEDIA_UNTRUSTED_QUOTA_BYTES",
}

// clearConfigEnv blanks every variable Load reads; getEnv treats empty values as unset.
func clearConfigEnv(t *testing.T) {
	t.Helper()
	for _, k := range configEnvKeys {
		t.Setenv(k, "")
	}
}

// setRealValues supplies non-default values built at runtime (not real credentials).
func setRealValues(t *testing.T) {
	t.Helper()
	t.Setenv("JWT_SECRET", strings.Repeat("j", 40))
	t.Setenv("SIGNING_SECRET", strings.Repeat("s", 40))
	t.Setenv("CLOUDFLARE_R2_BUCKET", "bucket")
	t.Setenv("CLOUDFLARE_R2_ENDPOINT", "https://r2.example.invalid")
	t.Setenv("CLOUDFLARE_R2_ACCESS_KEY_ID", "id-"+strings.Repeat("x", 8))
	t.Setenv("CLOUDFLARE_R2_SECRET_ACCESS_KEY", "key-"+strings.Repeat("y", 8))
}

func TestUnsetGoEnvFailsClosed(t *testing.T) {
	clearConfigEnv(t)
	cfg := Load()
	if cfg.Env != EnvProduction {
		t.Fatalf("expected unset GO_ENV to be treated as production, got %q", cfg.Env)
	}
	if cfg.JWTSecret != "" || cfg.SigningSecret != "" {
		t.Fatalf("dev secrets must not be used when GO_ENV is unset")
	}
	if err := cfg.Validate(); err == nil {
		t.Fatalf("expected validation failure without real secrets when GO_ENV is unset")
	}
	if slices.Contains(cfg.CORSOrigins, "http://localhost") {
		t.Fatalf("localhost CORS origins must not be allowed when GO_ENV is unset")
	}
}

func TestOnlyExplicitDevEnvsGetDevDefaults(t *testing.T) {
	for _, env := range []string{"development", "test", " Development "} {
		clearConfigEnv(t)
		t.Setenv("GO_ENV", env)
		cfg := Load()
		if cfg.JWTSecret != defaultDevJWTSecret || cfg.SigningSecret != defaultDevSigningSecret {
			t.Fatalf("GO_ENV=%q: expected dev default secrets", env)
		}
		if err := cfg.Validate(); err != nil {
			t.Fatalf("GO_ENV=%q: expected dev config to validate, got %v", env, err)
		}
		if !slices.Contains(cfg.CORSOrigins, "http://localhost") {
			t.Fatalf("GO_ENV=%q: expected localhost CORS origins in development", env)
		}
	}

	for _, env := range []string{"production", "staging", "prod", "dev", "preview"} {
		clearConfigEnv(t)
		t.Setenv("GO_ENV", env)
		cfg := Load()
		if cfg.JWTSecret != "" || cfg.SigningSecret != "" {
			t.Fatalf("GO_ENV=%q: dev secrets must not be used", env)
		}
		if err := cfg.Validate(); err == nil {
			t.Fatalf("GO_ENV=%q: expected validation failure without real secrets", env)
		}
	}
}

func TestStrictValidationRejectsDevAndWeakSecrets(t *testing.T) {
	clearConfigEnv(t)
	t.Setenv("GO_ENV", "staging")
	setRealValues(t)
	if err := Load().Validate(); err != nil {
		t.Fatalf("expected real values to validate outside development, got %v", err)
	}

	t.Setenv("JWT_SECRET", defaultDevJWTSecret)
	if err := Load().Validate(); err == nil {
		t.Fatalf("expected the published dev JWT secret to be rejected outside development")
	}
	setRealValues(t)
	t.Setenv("SIGNING_SECRET", strings.Repeat("j", 40))
	if err := Load().Validate(); err == nil {
		t.Fatalf("expected identical JWT and signing secrets to be rejected")
	}
	setRealValues(t)
	t.Setenv("SIGNING_SECRET", "short")
	if err := Load().Validate(); err == nil {
		t.Fatalf("expected a short signing secret to be rejected")
	}
	setRealValues(t)
	t.Setenv("CLOUDFLARE_R2_BUCKET", "")
	if err := Load().Validate(); err == nil {
		t.Fatalf("expected missing R2 bucket to be rejected outside development")
	}
}

func TestUploadPolicySettings(t *testing.T) {
	clearConfigEnv(t)
	cfg := Load()
	if !reflect.DeepEqual(cfg.TrustedUploadRoles, []string{"admin"}) {
		t.Fatalf("expected admin-only trusted roles by default, got %v", cfg.TrustedUploadRoles)
	}
	if cfg.AllowUntrustedPrivateUploads {
		t.Fatalf("untrusted uploads must be off by default")
	}
	if cfg.UntrustedQuotaObjects != defaultUntrustedQuotaObjects || cfg.UntrustedQuotaBytes != defaultUntrustedQuotaBytes {
		t.Fatalf("unexpected default quotas: %d objects, %d bytes", cfg.UntrustedQuotaObjects, cfg.UntrustedQuotaBytes)
	}

	t.Setenv("MEDIA_TRUSTED_ROLES", " Admin, editor ,, ")
	t.Setenv("MEDIA_ALLOW_UNTRUSTED_PRIVATE_UPLOADS", "true")
	t.Setenv("MEDIA_UNTRUSTED_QUOTA_OBJECTS", "5")
	t.Setenv("MEDIA_UNTRUSTED_QUOTA_BYTES", "1048576")
	cfg = Load()
	if !reflect.DeepEqual(cfg.TrustedUploadRoles, []string{"admin", "editor"}) {
		t.Fatalf("expected parsed trusted roles, got %v", cfg.TrustedUploadRoles)
	}
	if !cfg.AllowUntrustedPrivateUploads || cfg.UntrustedQuotaObjects != 5 || cfg.UntrustedQuotaBytes != 1<<20 {
		t.Fatalf("unexpected upload policy settings: %+v", cfg)
	}

	t.Setenv("MEDIA_TRUSTED_ROLES", " , ")
	t.Setenv("MEDIA_ALLOW_UNTRUSTED_PRIVATE_UPLOADS", "yes-please")
	t.Setenv("MEDIA_UNTRUSTED_QUOTA_OBJECTS", "0")
	t.Setenv("MEDIA_UNTRUSTED_QUOTA_BYTES", "-5")
	cfg = Load()
	if !reflect.DeepEqual(cfg.TrustedUploadRoles, []string{"admin"}) {
		t.Fatalf("blank trusted role list must fall back to admin, got %v", cfg.TrustedUploadRoles)
	}
	if cfg.AllowUntrustedPrivateUploads {
		t.Fatalf("unparseable boolean must leave untrusted uploads off")
	}
	if cfg.UntrustedQuotaObjects != defaultUntrustedQuotaObjects || cfg.UntrustedQuotaBytes != defaultUntrustedQuotaBytes {
		t.Fatalf("invalid quotas must fall back to defaults, got %d objects, %d bytes", cfg.UntrustedQuotaObjects, cfg.UntrustedQuotaBytes)
	}
}
