package r2

import (
	"context"
	"net/url"
	"strings"
	"testing"
	"time"

	"github.com/aws/aws-sdk-go-v2/aws"
	"github.com/aws/aws-sdk-go-v2/credentials"
	"github.com/aws/aws-sdk-go-v2/service/s3"
)

// newOfflineStore builds a store whose presigner never touches the network; the credentials are
// placeholders built at runtime.
func newOfflineStore() *ObjectStore {
	client := s3.New(s3.Options{
		Region:       "auto",
		BaseEndpoint: aws.String("https://r2.example.invalid"),
		UsePathStyle: true,
		Credentials:  credentials.NewStaticCredentialsProvider("test-"+strings.Repeat("i", 8), strings.Repeat("s", 40), ""),
	})
	return &ObjectStore{client: client, presignClient: s3.NewPresignClient(client), bucket: "bucket"}
}

func TestPresignPutObjectBindsContentLengthAndType(t *testing.T) {
	store := newOfflineStore()
	raw, err := store.PresignPutObject(context.Background(), "staging/assets/u1/a.png", "image/png", 4096, 15*time.Minute)
	if err != nil {
		t.Fatalf("presign failed: %v", err)
	}
	u, err := url.Parse(raw)
	if err != nil {
		t.Fatalf("invalid presigned URL: %v", err)
	}
	signed := strings.Split(u.Query().Get("X-Amz-SignedHeaders"), ";")
	has := func(h string) bool {
		for _, s := range signed {
			if s == h {
				return true
			}
		}
		return false
	}
	if !has("content-length") || !has("content-type") || !has("host") {
		t.Fatalf("expected content-length, content-type and host to be signed, got %v", signed)
	}
	if u.Query().Get("X-Amz-Expires") != "900" {
		t.Fatalf("expected 15 minute expiry, got %q", u.Query().Get("X-Amz-Expires"))
	}
}

func TestPresignPutObjectRequiresPositiveLength(t *testing.T) {
	store := newOfflineStore()
	for _, n := range []int64{0, -1} {
		if _, err := store.PresignPutObject(context.Background(), "staging/assets/u1/a.png", "image/png", n, time.Minute); err == nil {
			t.Fatalf("expected presign with content length %d to be refused", n)
		}
	}
}
