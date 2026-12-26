package media

import (
	"context"
	"strings"
	"sync"

	"api/media/internal/domain/event"
	"api/media/internal/domain/port"
	"api/media/internal/pkg/apperr"

	"github.com/google/uuid"
)

type DeleteAssetUseCase struct {
	store    port.ObjectStore
	repo     port.AssetRepository
	bus      event.EventBus
	deleting *sync.Map
}

func NewDeleteAssetUseCase(store port.ObjectStore, repo port.AssetRepository, bus event.EventBus) *DeleteAssetUseCase {
	if bus == nil {
		bus = event.NoopEventBus{}
	}
	return &DeleteAssetUseCase{
		store:    store,
		repo:     repo,
		bus:      bus,
		deleting: &sync.Map{},
	}
}

// WithDeletingMap binds a shared in-flight delete map (used by Factory across HTTP requests).
func (uc *DeleteAssetUseCase) WithDeletingMap(deleting *sync.Map) *DeleteAssetUseCase {
	if deleting != nil {
		uc.deleting = deleting
	}
	return uc
}

func (uc *DeleteAssetUseCase) Execute(ctx context.Context, in DeleteAssetInput) error {
	if strings.TrimSpace(in.Actor.UserID) == "" {
		return apperr.Unauthorized("Unauthorized")
	}
	if _, err := uuid.Parse(in.AssetID); err != nil {
		return apperr.Validation("invalid asset ID UUID")
	}
	if uc.repo == nil {
		return apperr.Unavailable("asset database is not configured")
	}

	// Serialize concurrent deletes of the same AssetID on this replica so duplicate requests
	// do not double-delete or double-purge Cloudflare CDN cache.
	if _, alreadyDeleting := uc.deleting.LoadOrStore(in.AssetID, struct{}{}); alreadyDeleting {
		return apperr.Conflict("asset deletion already in progress")
	}
	defer uc.deleting.Delete(in.AssetID)

	asset, err := uc.repo.FindByID(ctx, in.AssetID)
	if err != nil {
		return err
	}
	if !asset.CanAccess(in.Actor.UserID, in.Actor.Role) {
		return apperr.Forbidden("Forbidden")
	}

	if err := uc.store.DeleteObject(ctx, asset.R2Key); err != nil {
		return apperr.External("failed to delete object from storage", err)
	}
	// Emit AssetDeletedEvent right after R2 deletion succeeds so Cloudflare Edge Cache is
	// always purged even if the subsequent DB metadata delete hits a transient error.
	asset.MarkDeleted()
	_ = uc.bus.Publish(ctx, asset.PullEvents()...)

	if err := uc.repo.Delete(ctx, asset.ID); err != nil && !apperr.IsType(err, apperr.TypeNotFound) {
		return apperr.System("failed to delete asset metadata", err)
	}
	return nil
}
