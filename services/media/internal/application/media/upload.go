package media

import (
	"context"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"fmt"
	"io"
	"strings"
	"sync"

	"api/media/internal/domain/event"
	"api/media/internal/domain/model"
	"api/media/internal/domain/port"
	"api/media/internal/pkg/apperr"

	"github.com/google/uuid"
)

type UploadUseCase struct {
	store          port.ObjectStore
	repo           port.AssetRepository
	signer         port.URLSigner
	bus            event.EventBus
	cdnBaseURL     string
	maxUploadBytes int64
	policy         UploadPolicy
	quotaLocks     *QuotaLocker
	uploading      *sync.Map
}

func NewUploadUseCase(
	store port.ObjectStore,
	repo port.AssetRepository,
	signer port.URLSigner,
	bus event.EventBus,
	cdnBaseURL string,
	maxUploadBytes int64,
	policy UploadPolicy,
) *UploadUseCase {
	if maxUploadBytes <= 0 {
		maxUploadBytes = 100 << 20
	}
	if bus == nil {
		bus = event.NoopEventBus{}
	}
	return &UploadUseCase{
		store:          store,
		repo:           repo,
		signer:         signer,
		bus:            bus,
		cdnBaseURL:     strings.TrimRight(cdnBaseURL, "/"),
		maxUploadBytes: maxUploadBytes,
		policy:         policy.Normalized(),
		quotaLocks:     NewQuotaLocker(),
		uploading:      &sync.Map{},
	}
}

// WithQuotaLocker binds a shared per-user QuotaLocker (used by Factory across HTTP requests).
func (uc *UploadUseCase) WithQuotaLocker(locker *QuotaLocker) *UploadUseCase {
	if locker != nil {
		uc.quotaLocks = locker
	}
	return uc
}

// WithUploadingMap binds a shared map of in-flight live R2 keys (used by Factory to coordinate
// concurrent uploads and deletes on the same replica).
func (uc *UploadUseCase) WithUploadingMap(uploading *sync.Map) *UploadUseCase {
	if uploading != nil {
		uc.uploading = uploading
	}
	return uc
}

func (uc *UploadUseCase) Execute(ctx context.Context, in UploadInput) (*AssetDTO, error) {
	if strings.TrimSpace(in.Actor.UserID) == "" {
		return nil, apperr.Unauthorized("Unauthorized")
	}
	if in.File == nil {
		return nil, apperr.Validation("file is required")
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

	effectiveMax := uc.maxUploadBytes
	if filename.Ext == ".svg" && model.MaxSVGBytes < effectiveMax {
		effectiveMax = model.MaxSVGBytes
	}
	if filename.Ext == ".zip" && model.MaxZIPBytes < effectiveMax {
		effectiveMax = model.MaxZIPBytes
	}

	// Read 512 + 1 sentinel byte so DetectFileSignature knows whether a trailing UTF-8 rune was split by truncation.
	sniffBuf := make([]byte, 513)
	n, readErr := io.ReadFull(in.File, sniffBuf)
	if readErr != nil && !errors.Is(readErr, io.EOF) && !errors.Is(readErr, io.ErrUnexpectedEOF) {
		return nil, apperr.System("failed to read uploaded file", readErr)
	}
	sniffBuf = sniffBuf[:n]

	hash := sha256.New()
	hash.Write(sniffBuf)
	remainingBudget := effectiveMax - int64(n) + 1
	if remainingBudget < 0 {
		remainingBudget = 0
	}
	rest, err := io.Copy(hash, io.LimitReader(in.File, remainingBudget))
	if err != nil {
		return nil, apperr.System("failed to hash uploaded file", err)
	}
	totalSize := int64(n) + rest
	if totalSize == 0 {
		return nil, apperr.Validation("uploaded file is empty")
	}
	if totalSize > effectiveMax {
		if filename.Ext == ".svg" && totalSize > model.MaxSVGBytes {
			return nil, apperr.TooLarge("SVG file exceeds maximum allowed size (2 MiB)")
		}
		if filename.Ext == ".zip" && totalSize > model.MaxZIPBytes {
			return nil, apperr.TooLarge("ZIP archive exceeds maximum inspectable size (32 MiB)")
		}
		return nil, apperr.TooLarge("file exceeds maximum allowed size")
	}

	mimeType, err := model.ValidateUploadContent(filename, in.HeaderContentType, sniffBuf)
	if err != nil {
		return nil, err
	}

	if _, err := in.File.Seek(0, io.SeekStart); err != nil {
		return nil, apperr.System("failed to rewind uploaded file", err)
	}

	// Scan full SVG body (not just the first 512 bytes) to block scripts/event handlers/XXE anywhere in the document.
	if filename.Ext == ".svg" {
		if totalSize > model.MaxSVGBytes {
			return nil, apperr.TooLarge("SVG file exceeds maximum allowed size (2 MiB)")
		}
		svgBytes, readErr := io.ReadAll(io.LimitReader(in.File, model.MaxSVGBytes+1))
		if readErr != nil {
			return nil, apperr.System("failed to inspect SVG file", readErr)
		}
		if err := model.ValidateSVGContent(svgBytes); err != nil {
			return nil, err
		}
		if _, err := in.File.Seek(0, io.SeekStart); err != nil {
			return nil, apperr.System("failed to rewind uploaded file", err)
		}
	}

	// Scan PDF body (up to 16 MiB window) to reject embedded JS, launch actions, XFA, and polyglots.
	if filename.Ext == ".pdf" {
		pdfBytes, readErr := io.ReadAll(io.LimitReader(in.File, model.MaxPDFScanBytes))
		if readErr != nil {
			return nil, apperr.System("failed to inspect PDF file", readErr)
		}
		if err := model.ValidatePDFContent(pdfBytes); err != nil {
			return nil, err
		}
		if _, err := in.File.Seek(0, io.SeekStart); err != nil {
			return nil, apperr.System("failed to rewind uploaded file", err)
		}
	}

	// Inspect ZIP central directory (up to 32 MiB) to block zip-slip, nested executables, and zip bombs.
	if filename.Ext == ".zip" {
		zipBytes, readErr := io.ReadAll(io.LimitReader(in.File, model.MaxZIPBytes+1))
		if readErr != nil {
			return nil, apperr.System("failed to inspect ZIP archive", readErr)
		}
		if err := model.ValidateZIPContent(zipBytes); err != nil {
			return nil, err
		}
		if _, err := in.File.Seek(0, io.SeekStart); err != nil {
			return nil, apperr.System("failed to rewind uploaded file", err)
		}
	}

	hashHex := hex.EncodeToString(hash.Sum(nil))
	// Use a globally unique UUID key per upload (matching PresignUploadUseCase) so an asset's R2
	// object key is never reused after deletion, closing cross-replica delete/re-upload ABA races
	// while still persisting the full SHA-256 digest in asset metadata.
	objectID := uuid.NewString()
	r2Key := model.BuildObjectKey(visibility, in.Actor.UserID, objectID+filename.Ext)
	publicURL := fmt.Sprintf("%s/%s", uc.cdnBaseURL, r2Key)
	asset, err := model.NewAsset(
		in.Actor.UserID,
		filename,
		mimeType,
		totalSize,
		r2Key,
		publicURL,
		visibility,
		"",
		hashHex,
		map[string]any{},
	)
	if err != nil {
		return nil, err
	}

	// For untrusted accounts, hold the per-user quota lock across [checkQuota -> repo.Save]
	// (and release before R2 PutObject) so concurrent uploads cannot bypass object/byte quotas.
	unlockQuota := func() {}
	if !uc.policy.IsTrusted(in.Actor.Role) {
		unlockQuota = uc.quotaLocks.Lock(in.Actor.UserID)
	}
	if err := uc.policy.checkQuota(ctx, uc.repo, in.Actor, totalSize); err != nil {
		unlockQuota()
		return nil, err
	}

	// Mark r2Key as uploading on this replica across [repo.Save -> store.PutObject] so a
	// concurrent same-replica DeleteAsset returns 409 Conflict instead of racing R2 write.
	uc.uploading.Store(r2Key, struct{}{})
	defer uc.uploading.Delete(r2Key)

	// Atomically claim the r2Key in Postgres (UNIQUE(r2_key)) BEFORE writing to R2 so failed
	// uploads roll back cleanly without ever leaving dangling committed DB rows.
	if uc.repo != nil {
		saved, err := uc.repo.Save(ctx, asset)
		unlockQuota()
		if err != nil {
			if apperr.IsType(err, apperr.TypeConflict) {
				return nil, apperr.Conflict("asset already exists")
			}
			return nil, apperr.System("failed to persist asset metadata", err)
		}
		asset = saved
	} else {
		unlockQuota()
		asset.ID = objectID
	}

	etag, err := uc.store.PutObject(ctx, r2Key, in.File, mimeType)
	if err != nil {
		if uc.repo != nil {
			_ = uc.repo.Delete(ctx, asset.ID)
		}
		return nil, apperr.External("failed to upload object to storage", err)
	}
	asset.ETag = etag

	// Cross-replica Dekker re-check: if another replica deleted the DB row while PutObject was
	// in flight, delete the just-written R2 object and purge CDN so no unindexed orphan survives.
	if uc.repo != nil {
		if _, checkErr := uc.repo.FindByID(ctx, asset.ID); apperr.IsType(checkErr, apperr.TypeNotFound) {
			_ = uc.store.DeleteObject(ctx, r2Key)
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
