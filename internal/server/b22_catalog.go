// b22_catalog.go 负责 B2.2 特性数据库 schema 目录的哈希锁定加载、B2.1 遗留迁移步骤兼容合并
// 以及运行时 Oracle 数据库结构与迁移账本校验。
// 核心流程：loadB22Catalog 归一化换行后校验 SHA-256（兼容 72 步旧版目录与 89 步统一目录）；
// readyB22Catalog 核验特性表/列定义、迁移账本表及 n_schema_migrations 中全部步骤校验和。
// 关键不变量：目录字节必须严格匹配预置 SHA-256 指纹，且 8 条冻结的 B2.1 迁移步骤校验和不可缺失或被篡改。
package server

import (
	"bytes"
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"os"
)

// 通话记录特性目录的旧版（72 步）与统一版（89 步）SHA-256 锁定指纹。
const (
	callHistoryCatalogSHA        = "b9a43300d428f7003a8458862e1ff643d6e764b807681eeff2bf11ce200e243d"
	callHistoryCatalogUnifiedSHA = "2a144d183c64f6e540688dc775fc33dab21902ca7715966ba9e76c7669f1f214"
)

// b21CombinedLedgerSteps 记录冻结的 8 条 B2.1 专属迁移步骤及校验和，用于在旧版 72 步目录上补全 80-ID 联合集，
// 并在统一版 89 步目录中核验对应条目未被篡改。
// The exact eight B2.1-only entries of the frozen 80-ID union. The other 72
// entries come from the hash-pinned B2.2 feature catalog.
var b21CombinedLedgerSteps = map[string]string{
	"t28-bookmark-collections":         "6071aa78fb50077b8801b26d633455c0433c781b5b14f78e70983b57a1a97285",
	"t28-bookmark-collection-items":    "37dbfdd7d93828a9646024c09c7fa5e82f633ba8802032f60d766be88a658c6f",
	"t28-bookmark-collection-sequence": "957bd405e1e8593759c57d1e77e08310b24666c805617bc65a08f324c007e3b2",
	"t28-bm-coll-owner-idx":            "d995200776601bba393e8ba14ab6b1a6eaf4b24853e8897cf5f73412866f2e8e",
	"t28-bm-item-owner-post-idx":       "592ed83d016cef959ba4373d0718610fb7ee22e2893d5036200943757ec9d9ac",
	"b21-post-revision-seq":            "c35a81301c6dac8f87b12bc800a505a61b931c5791de39a15443720a554b1550",
	"b21-post-revisions":               "e8c80e45845896e887f80326f6fba2fa204c980d83fbb0786d9e35f0b9ca5adb",
	"b21-post-revisions-expiry":        "a509f0c9878132cc0703036585449879fbdb21aa55f25c02844e24c71df860b2",
}

// loadB22Catalog 从外部文件或嵌入字节加载 B2.2 schema 目录，统一 CRLF 换行并校验 SHA-256 指纹：
// 命中 legacySHA 时在 72 步目录基础上补全 8 条 B2.1 校验和；命中 unifiedSHA 时验证 89 步目录中这 8 条一致。
func loadB22Catalog(path string, embedded []byte, legacySHA, unifiedSHA string) *schemaCatalog {
	var raw []byte
	if path == "" {
		raw = embedded
	} else {
		var err error
		raw, err = os.ReadFile(path)
		if err != nil {
			return nil
		}
	}
	// 归一化 Windows 换行符，保证跨平台检出或挂载文件计算出的 SHA-256 一致。
	raw = bytes.ReplaceAll(raw, []byte("\r\n"), []byte("\n"))
	sum := sha256.Sum256(raw)
	digest := hex.EncodeToString(sum[:])
	var catalog schemaCatalog
	if json.Unmarshal(raw, &catalog) != nil {
		return nil
	}
	switch digest {
	case legacySHA:
		// 旧版 72 步目录不包含 B2.1 专属步骤，需无冲突地合入冻结的 8 条校验和。
		if len(catalog.MigrationChecksums) != 72 {
			return nil
		}
		for id, checksum := range b21CombinedLedgerSteps {
			if _, exists := catalog.MigrationChecksums[id]; exists {
				return nil
			}
			catalog.MigrationChecksums[id] = checksum
		}
	case unifiedSHA:
		// 统一版 89 步目录必须原样包含这 8 条 B2.1 步骤且校验和精确吻合。
		if len(catalog.MigrationChecksums) != 89 {
			return nil
		}
		for id, checksum := range b21CombinedLedgerSteps {
			if catalog.MigrationChecksums[id] != checksum {
				return nil
			}
		}
	default:
		return nil
	}
	return &catalog
}

// readyB22Catalog 校验数据库是否满足指定 B2.2 特性的就绪要求：
// 依次检查特性表/列结构、迁移账本表存在性以及 n_schema_migrations 中各必需步骤的校验和。
func readyB22Catalog(ctx context.Context, q schemaQueryer, catalog *schemaCatalog, feature string) error {
	if catalog == nil || validateFeatureSchema(ctx, q, *catalog, feature) != nil {
		return errSessionStore
	}
	ledger, err := schemaRows(ctx, q, `SELECT table_name AS NAME FROM user_tables WHERE table_name=:name`, sql.Named("name", catalog.Ledger.Table))
	if err != nil || len(ledger) != 1 {
		return errSessionStore
	}
	steps, err := schemaRows(ctx, q, `SELECT step_id, checksum FROM n_schema_migrations`)
	if err != nil {
		return errSessionStore
	}
	actual := make(map[string]string, len(steps))
	for _, step := range steps {
		actual[schemaText(step["STEP_ID"])] = schemaText(step["CHECKSUM"])
	}
	// 逐一核对特性声明的全部迁移步骤已在库中执行且 checksum 与锁定目录一致。
	for _, step := range catalog.Feature.Steps {
		if expected := catalog.MigrationChecksums[step.ID]; expected == "" || expected != actual[step.ID] {
			return errSessionStore
		}
	}
	return nil
}
