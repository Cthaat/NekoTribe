// 本文件负责帖子编辑历史功能的开关配置、Schema 契约目录加载与 SHA-256 完整性校验。
// 所有修订读写、归档与清扫操作均经 readyPostRevisions 统一门控，确保未签核目录或缺失表结构时快速降级为不可用。
package server

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"os"

	"github.com/Cthaat/NekoTribe/backend-go/contracts"
)

// 经签核的 post-revisions Schema 目录 SHA-256 白名单摘要（分别对应独立版与统一迁移版契约）。
const (
	postRevisionsCatalogSHA        = "70c02725476b667e0e8232cbf5966fc40c4657442ddde5486ddef2e433f3e3ad"
	postRevisionsCatalogUnifiedSHA = "8ac0b2c6b1b004f6028369a37b4b8a3c55660d24bc9a8717d610e7e8dec161f0"
)

// errPostRevisionsUnavailable 表示编辑历史特性被关闭、目录未通过完整性校验或数据库对象未就绪。
var errPostRevisionsUnavailable = errors.New("post revisions unavailable")

// postRevisionsConfig 保存编辑历史开关、已验签的 Schema 目录及动态审核员名册路径。
type postRevisionsConfig struct {
	enabled       bool
	catalog       *schemaCatalog
	reviewersPath string
}

// postRevisionsContext 是用于在 context.Context 中传递 postRevisionsConfig 的私有键类型。
type postRevisionsContext struct{}

// loadPostRevisions 从环境变量加载编辑历史配置：默认启用（仅当 NEKOTRIBE_POST_REVISIONS=="0" 时关闭），
// 并对内嵌或外部指定的 catalog 文件执行换行符归一化与 SHA-256 白名单验签，不通过则保持 catalog 为 nil。
func loadPostRevisions(lookup func(string) (string, bool)) postRevisionsConfig {
	flag, _ := lookup("NEKOTRIBE_POST_REVISIONS")
	path, _ := lookup("NEKOTRIBE_POST_REVISIONS_CATALOG")
	reviewersPath, _ := lookup("NEKO_UNREAD_MODERATION_ACCOUNTS_FILE")
	cfg := postRevisionsConfig{enabled: flag != "0", reviewersPath: reviewersPath}
	var raw []byte
	if path == "" {
		raw = contracts.PostRevisionsSchemaCatalog
	} else {
		var err error
		raw, err = os.ReadFile(path)
		if err != nil {
			return cfg
		}
	}
	// 统一 CRLF 为 LF 后再计算摘要，兼容 Windows/Linux 检出的契约文件。
	raw = bytes.ReplaceAll(raw, []byte("\r\n"), []byte("\n"))
	sum := sha256.Sum256(raw)
	digest := hex.EncodeToString(sum[:])
	var catalog schemaCatalog
	if (digest == postRevisionsCatalogSHA || digest == postRevisionsCatalogUnifiedSHA) && json.Unmarshal(raw, &catalog) == nil {
		cfg.catalog = &catalog
	}
	return cfg
}

// readyPostRevisions 校验编辑历史功能已开启、契约目录已验签，且目标数据库对象满足 post-revisions Schema 要求。
func readyPostRevisions(ctx context.Context, q schemaQueryer, cfg postRevisionsConfig) error {
	if !cfg.enabled || cfg.catalog == nil || validateFeatureSchema(ctx, q, *cfg.catalog, "post-revisions") != nil {
		return errPostRevisionsUnavailable
	}
	return nil
}
