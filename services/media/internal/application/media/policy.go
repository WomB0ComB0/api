package media

import (
	"context"
	"fmt"
	"strings"

	"api/media/internal/domain/model"
	"api/media/internal/domain/port"
	"api/media/internal/pkg/apperr"
)

const (
	DefaultTrustedUploadRole     = "admin"
	DefaultUntrustedQuotaObjects = 50
	DefaultUntrustedQuotaBytes   = int64(100 << 20)
)

// UploadPolicy decides who may store objects, under which visibility, and how much.
//
// Accounts whose role is in TrustedRoles may upload public and private assets with no quota.
// Any other account is refused unless AllowUntrustedPrivate is set; even then it may only store
// private assets, up to UntrustedMaxObjects objects and UntrustedMaxBytes bytes in total.
type UploadPolicy struct {
	TrustedRoles          []string
	AllowUntrustedPrivate bool
	UntrustedMaxObjects   int
	UntrustedMaxBytes     int64
}

// DefaultUploadPolicy trusts only the admin role and refuses uploads from every other account.
func DefaultUploadPolicy() UploadPolicy {
	return UploadPolicy{}.Normalized()
}

// Normalized returns a copy with safe values filled in: an empty role list means admin only,
// and a non-positive quota means the default quota (never "unlimited").
func (p UploadPolicy) Normalized() UploadPolicy {
	roles := make([]string, 0, len(p.TrustedRoles))
	for _, r := range p.TrustedRoles {
		if role := strings.ToLower(strings.TrimSpace(r)); role != "" {
			roles = append(roles, role)
		}
	}
	if len(roles) == 0 {
		roles = []string{DefaultTrustedUploadRole}
	}
	out := UploadPolicy{
		TrustedRoles:          roles,
		AllowUntrustedPrivate: p.AllowUntrustedPrivate,
		UntrustedMaxObjects:   p.UntrustedMaxObjects,
		UntrustedMaxBytes:     p.UntrustedMaxBytes,
	}
	if out.UntrustedMaxObjects <= 0 {
		out.UntrustedMaxObjects = DefaultUntrustedQuotaObjects
	}
	if out.UntrustedMaxBytes <= 0 {
		out.UntrustedMaxBytes = DefaultUntrustedQuotaBytes
	}
	return out
}

// IsTrusted reports whether role is in the trusted allowlist (exact match).
func (p UploadPolicy) IsTrusted(role string) bool {
	for _, r := range p.TrustedRoles {
		if r == role {
			return true
		}
	}
	return false
}

// CanUpload reports whether role may upload anything at all. Callers can use it to refuse a
// request before reading its body; authorize still makes the full decision.
func (p UploadPolicy) CanUpload(role string) bool {
	return p.IsTrusted(role) || p.AllowUntrustedPrivate
}

// authorize runs before any upload bytes are read or any URL is signed.
func (p UploadPolicy) authorize(actor Actor, vis model.Visibility) error {
	if p.IsTrusted(actor.Role) {
		return nil
	}
	if !p.AllowUntrustedPrivate {
		return apperr.Forbidden("uploads are restricted to trusted accounts")
	}
	if vis != model.VisibilityPrivate {
		return apperr.Forbidden("public uploads are restricted to trusted accounts; set visibility to private")
	}
	return nil
}

// checkQuota enforces the per-user quota for untrusted accounts before an object is stored.
// Without a repository the quota cannot be counted, so untrusted uploads fail closed.
func (p UploadPolicy) checkQuota(ctx context.Context, repo port.AssetRepository, actor Actor, incomingBytes int64) error {
	if p.IsTrusted(actor.Role) {
		return nil
	}
	if repo == nil {
		return apperr.Unavailable("upload quota cannot be enforced without asset persistence")
	}
	objects, used, err := repo.UsageByUser(ctx, actor.UserID)
	if err != nil {
		return apperr.System("failed to check upload quota", err)
	}
	if objects >= p.UntrustedMaxObjects {
		return apperr.Forbidden(fmt.Sprintf("upload quota exceeded: at most %d objects per account", p.UntrustedMaxObjects))
	}
	if incomingBytes < 0 || used < 0 || used > p.UntrustedMaxBytes-incomingBytes {
		return apperr.Forbidden(fmt.Sprintf("upload quota exceeded: at most %d bytes per account", p.UntrustedMaxBytes))
	}
	return nil
}
