// ai_public_terms_authority.go 负责校验并读取公共条款知识库的权威激活状态。
// 通过对静态条款目录计算规范化摘要，并与数据库单例表 n_ai_terms_active 的实时记录比对，
// 确保所有实例使用的静态条款版本、启用开关及代次（generation）与部署权威严格一致。
package server

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"errors"
	"fmt"
	"strconv"
)

// errTermsAuthorityUnavailable 表示数据库中的公共条款权威记录缺失、已停用或与本地目录摘要不一致。
var errTermsAuthorityUnavailable = errors.New("TERMS_AUTHORITY_UNAVAILABLE")

// termsAuthority 描述当前生效的公共条款目录摘要及其单调递增的部署代次。
type termsAuthority struct {
	Digest     string
	Generation int64
}

// publicTermsCatalogDigest 对校验后的公共条款目录按规范 ID 顺序生成带域分隔符和长度前缀的 SHA-256 摘要，
// 消除原始 JSON 字段顺序差异对摘要结果的影响。
// The validated parser supplies canonical ID order independently of JSON order.
func publicTermsCatalogDigest(raw []byte) (string, error) {
	catalog, err := parsePublicTermsCatalog(raw)
	if err != nil {
		return "", err
	}
	h := sha256.New()
	h.Write([]byte("neko-ai-terms-catalog-v1\x00"))
	for _, row := range catalog {
		for _, field := range []string{strconv.FormatInt(row.ID, 10), row.Version} {
			fmt.Fprintf(h, "%d:", len(field))
			h.Write([]byte(field))
		}
	}
	return hex.EncodeToString(h.Sum(nil)), nil
}

// readPublicTermsAuthority 以无锁模式实时读取并校验公共条款权威状态。
// The caller must authenticate the viewer before invoking this function. It performs
// a fresh read on every invocation and never substitutes a cached authority.
func readPublicTermsAuthority(ctx context.Context, conn knowledgeQueryer, viewer int64, raw []byte) (termsAuthority, error) {
	return readPublicTermsAuthorityMode(ctx, conn, viewer, raw, false)
}

// readPublicTermsAuthorityMode 从 n_ai_terms_active 单例表读取公共条款权威记录，
// 可按需追加 FOR UPDATE WAIT 5 行锁以在写路径中串行化代次一致性校验。
func readPublicTermsAuthorityMode(ctx context.Context, conn knowledgeQueryer, viewer int64, raw []byte, lock bool) (termsAuthority, error) {
	// 校验已认证查看者 ID 处于正数且不超过 JS 安全整数上限。
	if viewer <= 0 || viewer > 9007199254740991 {
		return termsAuthority{}, errKnowledgeInvalid
	}
	digest, err := publicTermsCatalogDigest(raw)
	if err != nil {
		return termsAuthority{}, errTermsAuthorityUnavailable
	}
	query := `SELECT catalog_digest,generation,enabled FROM n_ai_terms_active WHERE singleton_id=:singleton_id`
	if lock {
		query += ` FOR UPDATE WAIT 5`
	}
	rows, err := conn.QueryContext(ctx, query, sql.Named("singleton_id", 1))
	if err != nil {
		return termsAuthority{}, errTermsAuthorityUnavailable
	}
	defer rows.Close()
	if !rows.Next() {
		return termsAuthority{}, errTermsAuthorityUnavailable
	}
	var result termsAuthority
	var enabled int64
	// 严格校验仅存在唯一一行记录、摘要与本地内嵌目录完全一致、启用标志为 1 且代次合法。
	if rows.Scan(&result.Digest, &result.Generation, &enabled) != nil || rows.Next() || rows.Err() != nil || rows.Close() != nil || result.Digest != digest || enabled != 1 || !validKnowledgeID(result.Generation) {
		return termsAuthority{}, errTermsAuthorityUnavailable
	}
	return result, nil
}
