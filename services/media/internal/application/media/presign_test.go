package media_test

import (
	"context"
	"testing"

	"api/media/internal/application"
	"api/media/internal/application/media"
	"api/media/internal/domain/model"
	"api/media/internal/pkg/apperr"

	"github.com/google/uuid"
)

func newMediaFixture(maxUpload int64) (*memStore, *memRepo, *application.Factory) {
	store := &memStore{objects: map[string][]byte{}, types: map[string]string{}}
	repo := &memRepo{assets: map[string]*model.Asset{}}
	return store, repo, application.NewFactory(store, repo, nil, nil, nil, "https://cdn.mikeodnis.dev", maxUpload)
}

func TestPresignBindsDeclaredSize(t *testing.T) {
	store, _, factory := newMediaFixture(1 << 20)
	admin := media.Actor{UserID: uuid.NewString(), Role: "admin"}
	ctx := context.Background()

	out, err := factory.PresignUpload().Execute(ctx, media.PresignInput{
		Actor: admin, Filename: "pic.png", ContentType: "image/png", Size: 4096,
	})
	if err != nil {
		t.Fatalf("presign failed: %v", err)
	}
	if store.presignedSize != 4096 || out.Size != 4096 {
		t.Fatalf("expected declared size bound into presign, store=%d out=%d", store.presignedSize, out.Size)
	}
	if out.RequiredHeaders["Content-Length"] != "4096" || out.RequiredHeaders["Content-Type"] != "image/png" {
		t.Fatalf("expected required headers to carry the signed values, got %v", out.RequiredHeaders)
	}

	_, _, bigFactory := newMediaFixture(64 << 20)
	for name, tc := range map[string]struct {
		factory               *application.Factory
		filename, contentType string
		size                  int64
		want                  apperr.ErrorType
	}{
		"missing size":   {factory, "pic.png", "image/png", 0, apperr.TypeValidation},
		"negative size":  {factory, "pic.png", "image/png", -1, apperr.TypeValidation},
		"over max":       {factory, "pic.png", "image/png", (1 << 20) + 1, apperr.TypeTooLarge},
		"svg over cap":   {bigFactory, "icon.svg", "image/svg+xml", model.MaxSVGBytes + 1, apperr.TypeTooLarge},
		"zip over cap":   {bigFactory, "bundle.zip", "application/zip", model.MaxZIPBytes + 1, apperr.TypeTooLarge},
		"disallowed ext": {factory, "run.exe", "application/octet-stream", 10, apperr.TypeValidation},
	} {
		_, err := tc.factory.PresignUpload().Execute(ctx, media.PresignInput{
			Actor: admin, Filename: tc.filename, ContentType: tc.contentType, Size: tc.size,
		})
		if !apperr.IsType(err, tc.want) {
			t.Fatalf("%s: expected %s, got %v", name, tc.want, err)
		}
	}
}
