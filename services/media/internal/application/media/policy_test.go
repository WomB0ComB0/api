package media_test

import (
	"bytes"
	"context"
	"sync"
	"testing"

	"api/media/internal/application"
	"api/media/internal/application/media"
	"api/media/internal/domain/model"
	"api/media/internal/pkg/apperr"

	"github.com/google/uuid"
)

var testPNG = []byte("\x89PNG\r\n\x1a\npolicy-test-png")

func uploadPNG(f *application.Factory, actor media.Actor, visibility string, body []byte) (*media.AssetDTO, error) {
	return f.Upload().Execute(context.Background(), media.UploadInput{
		Actor:      actor,
		Filename:   "pic.png",
		Visibility: visibility,
		File:       bytes.NewReader(body),
	})
}

func pngWithSuffix(suffix string) []byte {
	return append(append([]byte{}, testPNG...), suffix...)
}

func TestDefaultPolicyDeniesUntrustedUploads(t *testing.T) {
	store, _, factory := newMediaFixture(10 << 20)
	user := media.Actor{UserID: uuid.NewString(), Role: "user"}
	ctx := context.Background()

	for _, vis := range []string{"", "public", "private"} {
		if _, err := uploadPNG(factory, user, vis, testPNG); !apperr.IsType(err, apperr.TypeForbidden) {
			t.Fatalf("expected forbidden upload for untrusted account (visibility %q), got %v", vis, err)
		}
	}
	if len(store.objects) != 0 {
		t.Fatalf("denied uploads must not reach storage, found %d objects", len(store.objects))
	}

	if _, err := factory.PresignUpload().Execute(ctx, media.PresignInput{
		Actor: user, Filename: "pic.png", ContentType: "image/png", Visibility: "private", Size: 10,
	}); !apperr.IsType(err, apperr.TypeForbidden) {
		t.Fatalf("expected forbidden presign for untrusted account, got %v", err)
	}

	// A staging object left over from before a demotion is refused at confirm and removed.
	stagingKey := model.BuildStagingKey(model.VisibilityPublic, user.UserID, uuid.NewString()+".png")
	store.objects[stagingKey] = testPNG
	store.types[stagingKey] = "image/png"
	if _, err := factory.ConfirmUpload().Execute(ctx, media.ConfirmUploadInput{
		Actor: user, Key: stagingKey, Filename: "pic.png",
	}); !apperr.IsType(err, apperr.TypeForbidden) {
		t.Fatalf("expected forbidden confirm for untrusted account, got %v", err)
	}
	if len(store.objects) != 0 {
		t.Fatalf("refused staging object must be deleted and never promoted, found %v", store.objects)
	}
}

func TestDefaultPolicyKeepsAdminUploadsWorking(t *testing.T) {
	_, repo, factory := newMediaFixture(10 << 20)
	admin := media.Actor{UserID: uuid.NewString(), Role: "admin"}

	out, err := uploadPNG(factory, admin, "", testPNG)
	if err != nil {
		t.Fatalf("admin public upload failed: %v", err)
	}
	if out.Visibility != "public" {
		t.Fatalf("expected default public visibility for admin, got %q", out.Visibility)
	}
	// Trusted roles never trigger the quota lookup.
	repo.queries = 0
	repo.usageQueries = 0
	if _, err := uploadPNG(factory, admin, "private", pngWithSuffix("x")); err != nil {
		t.Fatalf("admin private upload failed: %v", err)
	}
	if repo.usageQueries != 0 {
		t.Fatalf("expected no quota query for trusted role, got %d UsageByUser calls", repo.usageQueries)
	}
	if repo.queries != 2 { // Save + post-PutObject FindByID Dekker re-check
		t.Fatalf("expected Save + FindByID only for trusted role, got %d repository calls", repo.queries)
	}
}

func TestCustomTrustedRoles(t *testing.T) {
	_, _, base := newMediaFixture(10 << 20)
	factory := base.WithUploadPolicy(media.UploadPolicy{TrustedRoles: []string{" Editor ", "admin"}})
	editor := media.Actor{UserID: uuid.NewString(), Role: "editor"}
	if _, err := uploadPNG(factory, editor, "public", testPNG); err != nil {
		t.Fatalf("expected configured trusted role to upload publicly, got %v", err)
	}
	// The original factory keeps the admin-only default.
	if _, err := uploadPNG(base, editor, "public", testPNG); !apperr.IsType(err, apperr.TypeForbidden) {
		t.Fatalf("expected default factory to refuse non-admin role, got %v", err)
	}
	if p := (media.UploadPolicy{TrustedRoles: []string{" ", ""}}).Normalized(); !p.IsTrusted("admin") || p.IsTrusted("") {
		t.Fatalf("blank trusted role list must fall back to admin only, got %+v", p.TrustedRoles)
	}
	if p := (media.UploadPolicy{UntrustedMaxObjects: -1, UntrustedMaxBytes: 0}).Normalized(); p.UntrustedMaxObjects <= 0 || p.UntrustedMaxBytes <= 0 {
		t.Fatalf("non-positive quotas must fall back to defaults, got %+v", p)
	}
}

func TestUntrustedPrivateUploadsWithQuota(t *testing.T) {
	store, _, base := newMediaFixture(10 << 20)
	factory := base.WithUploadPolicy(media.UploadPolicy{
		AllowUntrustedPrivate: true,
		UntrustedMaxObjects:   2,
		UntrustedMaxBytes:     64,
	})
	user := media.Actor{UserID: uuid.NewString(), Role: "user"}
	ctx := context.Background()

	if _, err := uploadPNG(factory, user, "public", testPNG); !apperr.IsType(err, apperr.TypeForbidden) {
		t.Fatalf("expected public upload refusal for untrusted account, got %v", err)
	}
	if _, err := uploadPNG(factory, user, "", testPNG); !apperr.IsType(err, apperr.TypeForbidden) {
		t.Fatalf("expected implicit public upload refusal for untrusted account, got %v", err)
	}

	// Byte quota: an upload larger than the remaining budget is refused before storage.
	big := append(append([]byte{}, testPNG...), bytes.Repeat([]byte{0}, 80)...)
	if _, err := uploadPNG(factory, user, "private", big); !apperr.IsType(err, apperr.TypeForbidden) {
		t.Fatalf("expected byte quota refusal, got %v", err)
	}
	if len(store.objects) != 0 {
		t.Fatalf("quota-refused upload must not reach storage")
	}

	first, err := uploadPNG(factory, user, "private", testPNG)
	if err != nil {
		t.Fatalf("expected private upload within quota, got %v", err)
	}
	if first.Visibility != "private" {
		t.Fatalf("expected private asset, got %q", first.Visibility)
	}
	if _, err := uploadPNG(factory, user, "private", pngWithSuffix("b")); err != nil {
		t.Fatalf("expected second private upload within quota, got %v", err)
	}

	// Object quota reached: direct upload and presign are both refused.
	if _, err := uploadPNG(factory, user, "private", pngWithSuffix("c")); !apperr.IsType(err, apperr.TypeForbidden) {
		t.Fatalf("expected object quota refusal, got %v", err)
	}
	if _, err := factory.PresignUpload().Execute(ctx, media.PresignInput{
		Actor: user, Filename: "pic.png", ContentType: "image/png", Visibility: "private", Size: 4,
	}); !apperr.IsType(err, apperr.TypeForbidden) {
		t.Fatalf("expected presign quota refusal, got %v", err)
	}

	// Confirm re-checks the quota against the stored size and removes the staging object.
	other := media.Actor{UserID: uuid.NewString(), Role: "user"}
	pre, err := factory.PresignUpload().Execute(ctx, media.PresignInput{
		Actor: other, Filename: "pic.png", ContentType: "image/png", Visibility: "private", Size: 16,
	})
	if err != nil {
		t.Fatalf("expected presign within quota, got %v", err)
	}
	store.objects[pre.Key] = big
	store.types[pre.Key] = "image/png"
	if _, err := factory.ConfirmUpload().Execute(ctx, media.ConfirmUploadInput{
		Actor: other, Key: pre.Key, Filename: "pic.png",
	}); !apperr.IsType(err, apperr.TypeForbidden) {
		t.Fatalf("expected confirm quota refusal, got %v", err)
	}
	if _, ok := store.objects[pre.Key]; ok {
		t.Fatalf("quota-refused staging object must be deleted")
	}
}

func TestUntrustedUploadsFailClosedWithoutRepository(t *testing.T) {
	store := &memStore{objects: map[string][]byte{}, types: map[string]string{}}
	factory := application.NewFactory(store, nil, nil, nil, nil, "https://cdn.mikeodnis.dev", 10<<20).
		WithUploadPolicy(media.UploadPolicy{AllowUntrustedPrivate: true})
	user := media.Actor{UserID: uuid.NewString(), Role: "user"}
	if _, err := uploadPNG(factory, user, "private", testPNG); !apperr.IsType(err, apperr.TypeUnavailable) {
		t.Fatalf("expected unavailable when quota cannot be counted, got %v", err)
	}
	admin := media.Actor{UserID: uuid.NewString(), Role: "admin"}
	if _, err := uploadPNG(factory, admin, "public", testPNG); err != nil {
		t.Fatalf("admin upload without repository should still work, got %v", err)
	}
}

func TestConcurrentUntrustedUploadsRespectQuotaAcrossFactoryCalls(t *testing.T) {
	var mu sync.Mutex
	baseStore := &memStore{objects: map[string][]byte{}, types: map[string]string{}}
	store := &failingPutStore{memStore: baseStore, mu: &mu}
	baseRepo := &memRepo{assets: map[string]*model.Asset{}}
	repo := &lockedRepo{mu: &mu, inner: baseRepo}

	factory := application.NewFactory(store, repo, nil, nil, nil, "https://cdn.mikeodnis.dev", 10<<20).
		WithUploadPolicy(media.UploadPolicy{
			AllowUntrustedPrivate: true,
			UntrustedMaxObjects:   2,
			UntrustedMaxBytes:     1024,
		})
	user := media.Actor{UserID: uuid.NewString(), Role: "user"}

	// Fire 6 concurrent uploads through separate factory.Upload() calls (matching MediaHandler).
	const attempts = 6
	var wg sync.WaitGroup
	errs := make([]error, attempts)
	for i := 0; i < attempts; i++ {
		wg.Add(1)
		go func(idx int) {
			defer wg.Done()
			_, errs[idx] = uploadPNG(factory, user, "private", pngWithSuffix(uuid.NewString()))
		}(i)
	}
	wg.Wait()

	var okCount, forbiddenCount int
	for _, err := range errs {
		if err == nil {
			okCount++
		} else if apperr.IsType(err, apperr.TypeForbidden) {
			forbiddenCount++
		} else {
			t.Fatalf("unexpected error: %v", err)
		}
	}
	if okCount != 2 || forbiddenCount != attempts-2 {
		t.Fatalf("expected exactly 2 allowed and %d forbidden, got %d allowed and %d forbidden", attempts-2, okCount, forbiddenCount)
	}
	if len(baseRepo.assets) != 2 {
		t.Fatalf("expected exactly 2 stored objects under quota, got %d", len(baseRepo.assets))
	}
}
