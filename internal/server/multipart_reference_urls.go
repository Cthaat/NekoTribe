// 本文件提供 b13 分片上传已发布媒体资产在删除前的引用完整性检查工具。
// 上下游交互：mediaDeleteURLContext 由 media_delete.go 注入 StorageURLPolicy 到请求上下文；
// 删除保留命名空间媒体时由 media_delete.go 调用 checkPublishedURLs，依次汇总原图及合法归属的预览图键并委托 checkDeleteObjectReferences 校验引用。
// 关键不变量：仅纳入通过 ownedPreviewKey 验证严格隶属于原图的 medium/thumb 对象键，防止外部或伪造 URL 干扰删除守卫。
package server

import (
	"context"
	"database/sql"
)

// mediaDeleteURLContext 作为 context.Value 的私有键，用于在媒体删除流程中传递 StorageURLPolicy 以解析托管缩略图 URL。
type mediaDeleteURLContext struct{}

// checkPublishedURLs 在删除事务 tx 内检查 b13 已发布媒体的原图及其归属派生预览图（medium/thumb）是否仍被其他业务表引用；
// 任意对象键命中残留引用时立即返回对应冲突错误，阻止提前删除资产。
func checkPublishedURLs(ctx context.Context, tx *sql.Tx, policy StorageURLPolicy, media int64, original, medium, thumb string) error {
	keys := []string{original}
	// 仅把通过 ownedPreviewKey 证明确实隶属于当前 original 的中图与缩略图托管键加入引用检查列表。
	if ownedPreviewKey(original, medium, "medium") {
		keys = append(keys, medium)
	}
	if key, err := mediaManagedKey(policy, thumb); err == nil && ownedPreviewKey(original, key, "thumb") {
		keys = append(keys, key)
	}
	for _, key := range keys {
		// 传入 ignore=media 以忽略当前待删媒体自身记录，仅拦截外部引用。
		if err := checkDeleteObjectReferences(ctx, tx, media, key, media); err != nil {
			return err
		}
	}
	return nil
}
