package server

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"os"
	"strings"
)

const bookmarkCatalogSHA = "eb37893546e3764d20a1ccc29c653ced45e8670e8a1ee5bdc545b900c241c9cc"

var errBookmarkSchema = errors.New("bookmark collections unavailable")

type bookmarkCatalogContext struct{}

func loadBookmarkCatalog(path string) *schemaCatalog {
	if path == "" {
		return nil
	}
	raw, err := os.ReadFile(path)
	sum := sha256.Sum256(raw)
	if err != nil || hex.EncodeToString(sum[:]) != bookmarkCatalogSHA {
		return nil
	}
	var catalog schemaCatalog
	if json.Unmarshal(raw, &catalog) != nil {
		return nil
	}
	return &catalog
}

func bookmarkSchemaReady(ctx context.Context, q schemaQueryer) error {
	catalog, _ := ctx.Value(bookmarkCatalogContext{}).(*schemaCatalog)
	if catalog == nil || validateFeatureSchema(ctx, q, *catalog, "bookmark-collections") != nil {
		return errBookmarkSchema
	}
	return nil
}

var bookmarkSchemaPresenceSQL = optionalSchemaPresenceSQL(
	`'N_BOOKMARK_COLLECTIONS','N_BOOKMARK_COLLECTION_ITEMS','SEQ_BOOKMARK_COLLECTION_ID','IDX_BM_COLL_OWNER','IDX_BM_ITEM_OWNER_POST'`)

// An installed or partially installed feature must never fall back to a
// primary-only delete. A ledger-only installation also counts as present.
func bookmarkSchemaAbsent(ctx context.Context, tx *sql.Tx) (bool, error) {
	objects, recorded, err := optionalSchemaPresence(ctx, tx, bookmarkSchemaPresenceSQL, "t28-%")
	if err != nil {
		return false, errBookmarkSchema
	}
	return len(objects) == 0 && !recorded, nil
}

func matchingBookmarkStep(ctx context.Context, id, checksum string) bool {
	if !strings.HasPrefix(id, "t28-") {
		return false
	}
	catalog, _ := ctx.Value(bookmarkCatalogContext{}).(*schemaCatalog)
	if catalog == nil {
		return false
	}
	for _, step := range catalog.Feature.Steps {
		if id == step.ID && checksum == catalog.MigrationChecksums[id] {
			return true
		}
	}
	return false
}
