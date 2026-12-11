package server

import (
	"bytes"
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"errors"
	"os"

	"github.com/Cthaat/NekoTribe/backend-go/contracts"
)

const (
	bookmarkCatalogSHA            = "eb37893546e3764d20a1ccc29c653ced45e8670e8a1ee5bdc545b900c241c9cc"
	bookmarkCatalogWithHistorySHA = "0b10df70aff9054a179a32d675776377d4a5570ab10c4df07cbf144a582be525"
	bookmarkCatalogUnifiedSHA     = "9e70aa25e12f513e1bcd4151dcf40eb16c7f15918ff6c3c28d425e78b69083c1"
)

var errBookmarkSchema = errors.New("bookmark collections unavailable")

type bookmarkCatalogContext struct{}

func loadBookmarkCatalog(path string) *schemaCatalog {
	var raw []byte
	if path == "" {
		raw = contracts.BookmarkCollectionsSchemaCatalog
	} else {
		var err error
		raw, err = os.ReadFile(path)
		if err != nil {
			return nil
		}
	}
	raw = bytes.ReplaceAll(raw, []byte("\r\n"), []byte("\n"))
	sum := sha256.Sum256(raw)
	digest := hex.EncodeToString(sum[:])
	if digest != bookmarkCatalogSHA && digest != bookmarkCatalogWithHistorySHA && digest != bookmarkCatalogUnifiedSHA {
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
	catalog, _ := ctx.Value(bookmarkCatalogContext{}).(*schemaCatalog)
	switch id {
	case "b21-post-revision-seq", "b21-post-revisions", "b21-post-revisions-expiry":
		if revisions, _ := ctx.Value(postRevisionsContext{}).(postRevisionsConfig); revisions.catalog != nil {
			catalog = revisions.catalog
		}
		if catalog == nil {
			return false
		}
		expected, known := catalog.MigrationChecksums[id]
		return known && checksum == expected
	}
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
