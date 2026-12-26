package media

import (
	"context"
	"fmt"
	"path/filepath"
	"strconv"
	"strings"
	"sync"
	"time"

	"api/media/internal/domain/event"
	"api/media/internal/domain/model"
	"api/media/internal/domain/port"
	"api/media/internal/pkg/apperr"

	"github.com/google/uuid"
)

type PresignUploadUseCase struct {
	store          port.ObjectStore
	repo           port.AssetRepository
	cdnBaseURL     string
	maxUploadBytes int64
	policy         UploadPolicy
}

func NewPresignUploadUseCase(
	store port.ObjectStore,
	repo port.AssetRepository,
	cdnBaseURL string,
	maxUploadBytes int64,
	policy UploadPolicy,
) *PresignUploadUseCase {
	if maxUploadBytes <= 0 {
		maxUploadBytes = 100 << 20
	}
	return &PresignUploadUseCase{
		store:          store,
		repo:           repo,
		cdnBaseURL:     strings.TrimRight(cdnBaseURL, "/"),
		maxUploadBytes: maxUploadBytes,
		policy:         policy.Normalized(),
	}
}

// presignSizeLimit is the largest declared size a presigned PUT may carry for ext; it matches the
// limits ConfirmUpload enforces so an upload that would be refused at confirm is never signed.
func presignSizeLimit(ext string, maxUploadBytes int64) int64 {
	limit := maxUploadBytes
	if ext == ".svg" && model.MaxSVGBytes < limit {
		limit = model.MaxSVGBytes
	}
	if ext == ".zip" && model.MaxZIPBytes < limit {
		limit = model.MaxZIPBytes
	}
	return limit
}

func (uc *PresignUploadUseCase) Execute(ctx context.Context, in PresignInput) (*PresignOutput, error) {
	if strings.TrimSpace(in.Actor.UserID) == "" {
		return nil, apperr.Unauthorized("Unauthorized")
	}
	filename, err := model.ParseFilename(in.Filename)
	if err != nil {
		return nil, err
	}
	visibility, err := model.ParseVisibility(in.Visibility)
	if err != nil {
		return nil, err
	}
	if err := uc.policy.authorize(in.Actor, visibility); err != nil {
		return nil, err
	}
	contentType, err := model.ValidatePresignContentType(filename, in.ContentType)
	if err != nil {
		return nil, err
	}
	if in.Size <= 0 {
		return nil, apperr.Validation("size is required and must be the exact upload size in bytes")
	}
	if limit := presignSizeLimit(filename.Ext, uc.maxUploadBytes); in.Size > limit {
		return nil, apperr.TooLarge(fmt.Sprintf("declared size exceeds maximum allowed size (%d bytes)", limit))
	}
	if err := uc.policy.checkQuota(ctx, uc.repo, in.Actor, in.Size); err != nil {
		return nil, err
	}

	stagingKey := model.BuildStagingKey(visibility, in.Actor.UserID, uuid.NewString()+filename.Ext)
	finalKey := strings.TrimPrefix(stagingKey, "staging/")
	uploadURL, err := uc.store.PresignPutObject(ctx, stagingKey, contentType, in.Size, DefaultPresignTTL)
	if err != nil {
		return nil, apperr.External("failed to generate presigned upload URL", err)
	}

	return &PresignOutput{
		UploadURL:  uploadURL,
		URL:        uploadURL,
		Key:        stagingKey,
		PublicURL:  fmt.Sprintf("%s/%s", uc.cdnBaseURL, finalKey),
		Visibility: string(visibility),
		Size:       in.Size,
		RequiredHeaders: map[string]string{
			"Content-Type":   contentType,
			"Content-Length": strconv.FormatInt(in.Size, 10),
		},
		ExpiresAt: time.Now().UTC().Add(DefaultPresignTTL),
	}, nil
}

type ConfirmUploadUseCase struct {
	store          port.ObjectStore
	repo           port.AssetRepository
	signer         port.URLSigner
	bus            event.EventBus
	cdnBaseURL     string
	maxUploadBytes int64
	policy         UploadPolicy
	confirming     *sync.Map
	quotaLocks     *QuotaLocker
	uploading      *sync.Map
}

func NewConfirmUploadUseCase(
	store port.ObjectStore,
	repo port.AssetRepository,
	signer port.URLSigner,
	bus event.EventBus,
	cdnBaseURL string,
	maxUploadBytes int64,
	policy UploadPolicy,
) *ConfirmUploadUseCase {
	if maxUploadBytes <= 0 {
		maxUploadBytes = 100 << 20
	}
	if bus == nil {
		bus = event.NoopEventBus{}
	}
	return &ConfirmUploadUseCase{
		store:          store,
		repo:           repo,
		signer:         signer,
		bus:            bus,
		cdnBaseURL:     strings.TrimRight(cdnBaseURL, "/"),
		maxUploadBytes: maxUploadBytes,
		policy:         policy.Normalized(),
		confirming:     &sync.Map{},
		quotaLocks:     NewQuotaLocker(),
		uploading:      &sync.Map{},
	}
}

// WithSharedLocks binds shared confirming and quota coordination locks across HTTP requests.
func (uc *ConfirmUploadUseCase) WithSharedLocks(confirming *sync.Map, quotaLocks *QuotaLocker) *ConfirmUploadUseCase {
	if confirming != nil {
		uc.confirming = confirming
	}
	if quotaLocks != nil {
		uc.quotaLocks = quotaLocks
	}
	return uc
}

// WithUploadingMap binds a shared map of in-flight live R2 keys (used by Factory to coordinate
// concurrent promotions and deletes on the same replica).
func (uc *ConfirmUploadUseCase) WithUploadingMap(uploading *sync.Map) *ConfirmUploadUseCase {
	if uploading != nil {
		uc.uploading = uploading
	}
	return uc
}

func (uc *ConfirmUploadUseCase) Execute(ctx context.Context, in ConfirmUploadInput) (*AssetDTO, error) {
	if strings.TrimSpace(in.Actor.UserID) == "" {
		return nil, apperr.Unauthorized("Unauthorized")
	}

	filename, err := model.ParseFilename(in.Filename)
	if err != nil {
		return nil, err
	}
	cleanKey := strings.TrimLeft(strings.TrimSpace(in.Key), "/")
	visibility, finalKey, err := model.ValidateStagingKey(cleanKey, in.Actor.UserID)
	if err != nil {
		return nil, err
	}
	if strings.ToLower(filepath.Ext(cleanKey)) != filename.Ext {
		return nil, apperr.Validation("confirmed filename extension does not match object key extension")
	}
	if err := model.ValidateMetadata(in.Metadata); err != nil {
		return nil, err
	}
	// Re-check the policy at confirm time: the role may have changed since the URL was signed.
	// The staging key is owned by this actor (ValidateStagingKey), so removing it is safe.
	if err := uc.policy.authorize(in.Actor, visibility); err != nil {
		_ = uc.store.DeleteObject(ctx, cleanKey)
		return nil, err
	}

	// Serialize concurrent confirmation attempts for the same finalKey on this replica
	// before inspecting live/staging storage.
	if _, alreadyInFlight := uc.confirming.LoadOrStore(finalKey, struct{}{}); alreadyInFlight {
		return nil, apperr.Conflict("upload confirmation already in progress")
	}
	defer uc.confirming.Delete(finalKey)

	// Single-use presign invariant: once finalKey exists in live storage, re-confirming via a reused
	// presigned URL must be refused with 409 Conflict so immutable CDN assets can never be mutated.
	if _, existsErr := uc.store.HeadObject(ctx, finalKey); existsErr == nil {
		_ = uc.store.DeleteObject(ctx, cleanKey)
		return nil, apperr.Conflict("upload has already been confirmed")
	}

	meta, err := uc.store.HeadObject(ctx, cleanKey)
	if err != nil {
		return nil, apperr.NotFound("uploaded object not found in storage")
	}
	if meta.Size <= 0 {
		_ = uc.store.DeleteObject(ctx, cleanKey)
		return nil, apperr.Validation("uploaded file is empty")
	}
	if meta.Size > uc.maxUploadBytes {
		_ = uc.store.DeleteObject(ctx, cleanKey)
		return nil, apperr.TooLarge("file exceeds maximum allowed size")
	}
	if filename.Ext == ".svg" && meta.Size > model.MaxSVGBytes {
		_ = uc.store.DeleteObject(ctx, cleanKey)
		return nil, apperr.TooLarge("SVG file exceeds maximum allowed size (2 MiB)")
	}
	if filename.Ext == ".zip" && meta.Size > model.MaxZIPBytes {
		_ = uc.store.DeleteObject(ctx, cleanKey)
		return nil, apperr.TooLarge("ZIP archive exceeds maximum inspectable size (32 MiB)")
	}
	if err := uc.policy.checkQuota(ctx, uc.repo, in.Actor, meta.Size); err != nil {
		_ = uc.store.DeleteObject(ctx, cleanKey)
		return nil, err
	}

	// Read 512 + 1 sentinel byte for non-active formats so split multi-byte UTF-8 runes at byte 512 are recognized.
	readLimit := int64(513)
	switch filename.Ext {
	case ".svg":
		readLimit = model.MaxSVGBytes
	case ".pdf":
		readLimit = model.MaxPDFScanBytes
		if meta.Size < readLimit {
			readLimit = meta.Size
		}
	case ".zip":
		readLimit = meta.Size
	}
	// Pin both ReadObjectHead and CopyObject to meta.ETag (S3 IfMatch / CopySourceIfMatch)
	// so concurrent PUTs to the staging key during confirmation abort atomically (zero TOCTOU window).
	headBytes, err := uc.store.ReadObjectHead(ctx, cleanKey, readLimit, meta.ETag)
	if err != nil {
		return nil, apperr.Conflict("uploaded object changed during verification; retry upload")
	}
	mimeType, err := model.ValidateUploadContent(filename, meta.ContentType, headBytes)
	if err != nil {
		_ = uc.store.DeleteObject(ctx, cleanKey)
		return nil, err
	}
	switch filename.Ext {
	case ".svg":
		if err := model.ValidateSVGContent(headBytes); err != nil {
			_ = uc.store.DeleteObject(ctx, cleanKey)
			return nil, err
		}
	case ".pdf":
		if err := model.ValidatePDFContent(headBytes); err != nil {
			_ = uc.store.DeleteObject(ctx, cleanKey)
			return nil, err
		}
	case ".zip":
		if err := model.ValidateZIPContent(headBytes); err != nil {
			_ = uc.store.DeleteObject(ctx, cleanKey)
			return nil, err
		}
	}

	publicURL := fmt.Sprintf("%s/%s", uc.cdnBaseURL, finalKey)
	asset, err := model.NewAsset(
		in.Actor.UserID,
		filename,
		mimeType,
		meta.Size,
		finalKey,
		publicURL,
		visibility,
		meta.ETag,
		"",
		in.Metadata,
	)
	if err != nil {
		return nil, err
	}

	// Mark finalKey as uploading on this replica across [repo.Save -> store.CopyObject] so a
	// concurrent same-replica DeleteAsset returns 409 Conflict instead of racing promotion.
	uc.uploading.Store(finalKey, struct{}{})
	defer uc.uploading.Delete(finalKey)

	// Atomically claim finalKey in Postgres BEFORE promoting the staging object into live storage.
	// For untrusted accounts, hold the per-user quota lock across the final quota re-check + Save
	// so concurrent confirms/uploads cannot bypass object or byte quotas.
	unlockQuota := func() {}
	if !uc.policy.IsTrusted(in.Actor.Role) {
		unlockQuota = uc.quotaLocks.Lock(in.Actor.UserID)
		if err := uc.policy.checkQuota(ctx, uc.repo, in.Actor, meta.Size); err != nil {
			unlockQuota()
			_ = uc.store.DeleteObject(ctx, cleanKey)
			return nil, err
		}
	}
	if uc.repo != nil {
		saved, err := uc.repo.Save(ctx, asset)
		unlockQuota()
		if err != nil {
			if apperr.IsType(err, apperr.TypeConflict) {
				// Do not delete cleanKey here: the winning confirm may still be promoting it.
				return nil, apperr.Conflict("upload has already been confirmed")
			}
			return nil, apperr.System("failed to persist asset metadata", err)
		}
		asset = saved
	} else {
		unlockQuota()
		asset.ID = uuid.NewString()
	}

	// Atomically promote verified staging object into live serving prefix with canonical Content-Type,
	// closing pre-confirm serving, mid-confirm ETag TOCTOU, and post-confirm overwrites.
	promotedETag, err := uc.store.CopyObject(ctx, cleanKey, finalKey, mimeType, meta.ETag)
	if err != nil {
		if uc.repo != nil {
			_ = uc.repo.Delete(ctx, asset.ID)
		}
		return nil, apperr.Conflict("uploaded object changed during promotion; retry upload")
	}
	if promotedETag != "" {
		asset.ETag = promotedETag
	}
	_ = uc.store.DeleteObject(ctx, cleanKey)

	// Cross-replica Dekker re-check: if another replica deleted the DB row while CopyObject was
	// in flight, delete the promoted live R2 object and purge CDN so no unindexed orphan survives.
	if uc.repo != nil {
		if _, checkErr := uc.repo.FindByID(ctx, asset.ID); apperr.IsType(checkErr, apperr.TypeNotFound) {
			_ = uc.store.DeleteObject(ctx, finalKey)
			asset.MarkDeleted()
			_ = uc.bus.Publish(ctx, asset.PullEvents()...)
			return nil, apperr.Conflict("asset was deleted during upload")
		}
	}

	asset.MarkUploaded()
	_ = uc.bus.Publish(ctx, asset.PullEvents()...)

	dto := ToAssetDTO(asset, uc.cdnBaseURL, uc.signer)
	return &dto, nil
}
