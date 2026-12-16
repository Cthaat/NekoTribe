// bookmark_schema.go 负责书签收藏夹特性的 Oracle Schema 目录加载、完整性校验与安装态检测：
// 通过 SHA-256 白名单锁定受信任的契约目录，在业务读写前校验物理对象与账本就绪，
// 并在清理/删除路径提供严格“完全未安装”判定以避免半安装状态静默漏删。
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

// 受信任的书签收藏夹 Schema 目录 SHA-256 摘要白名单（分别对应独立版、含修订历史版与统一目录版）。
const (
	bookmarkCatalogSHA            = "eb37893546e3764d20a1ccc29c653ced45e8670e8a1ee5bdc545b900c241c9cc"
	bookmarkCatalogWithHistorySHA = "0b10df70aff9054a179a32d675776377d4a5570ab10c4df07cbf144a582be525"
	bookmarkCatalogUnifiedSHA     = "9e70aa25e12f513e1bcd4151dcf40eb16c7f15918ff6c3c28d425e78b69083c1"
)

// errBookmarkSchema 表示书签收藏夹所需的 Schema 目录未加载或数据库物理结构未就绪。
var errBookmarkSchema = errors.New("bookmark collections unavailable")

// bookmarkCatalogContext 用作在 context.Context 中传递书签收藏夹 Schema 目录的键。
type bookmarkCatalogContext struct{}

// loadBookmarkCatalog 加载内嵌或指定路径的书签收藏夹 Schema 目录，规范化换行符后校验 SHA-256 白名单并反序列化。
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
	// 统一将 CRLF 归一化为 LF，避免跨平台检出导致 SHA-256 校验失败。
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

// bookmarkSchemaReady 从上下文获取已加载目录，并校验数据库中 bookmark-collections 特性对象与迁移记录均完整有效。
func bookmarkSchemaReady(ctx context.Context, q schemaQueryer) error {
	catalog, _ := ctx.Value(bookmarkCatalogContext{}).(*schemaCatalog)
	if catalog == nil || validateFeatureSchema(ctx, q, *catalog, "bookmark-collections") != nil {
		return errBookmarkSchema
	}
	return nil
}

// bookmarkSchemaPresenceSQL 查询书签收藏夹相关的物理表、序列与索引是否存在。
var bookmarkSchemaPresenceSQL = optionalSchemaPresenceSQL(
	`'N_BOOKMARK_COLLECTIONS','N_BOOKMARK_COLLECTION_ITEMS','SEQ_BOOKMARK_COLLECTION_ID','IDX_BM_COLL_OWNER','IDX_BM_ITEM_OWNER_POST'`)

// bookmarkSchemaAbsent 判断书签收藏夹特性是否完全未安装（物理对象集合为空且账本无 t28-% 记录）；
// 只要存在部分物理对象或仅存在迁移账本记录，均返回 false，防止删除链路错误回退为只删主表。
// An installed or partially installed feature must never fall back to a
// primary-only delete. A ledger-only installation also counts as present.
func bookmarkSchemaAbsent(ctx context.Context, tx *sql.Tx) (bool, error) {
	objects, recorded, err := optionalSchemaPresence(ctx, tx, bookmarkSchemaPresenceSQL, "t28-%")
	if err != nil {
		return false, errBookmarkSchema
	}
	return len(objects) == 0 && !recorded, nil
}

// matchingBookmarkStep 检查迁移账本中某条 step_id/checksum 是否合法属于书签收藏夹目录或 B2.1 帖子修订历史步骤。
func matchingBookmarkStep(ctx context.Context, id, checksum string) bool {
	catalog, _ := ctx.Value(bookmarkCatalogContext{}).(*schemaCatalog)
	switch id {
	case "b21-post-revision-seq", "b21-post-revisions", "b21-post-revisions-expiry":
		// 若上下文单独配置了 B2.1 修订历史目录，则优先以其校验和为准，否则回落到统一书签目录。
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
