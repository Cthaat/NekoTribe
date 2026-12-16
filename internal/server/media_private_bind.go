// 本文件负责私密媒体资产在绑定到聊天消息或非公开帖子时的资格校验，以及帖子变更可见性时的残留私密附件拦截。
// 上下游交互：在发帖、编辑帖子或发送聊天消息的数据库事务锁定资产行后调用 checkPrivateMediaBinding 与
// rejectRetainedPrivatePostMedia，依赖 contracts.MediaPrivateBind 中声明的契约 SQL。
// 关键不变量：私密资产必须严格匹配 private/<scope>/ 路径前缀、通过归属校验且尚未被私信直连表占用，防止跨上下文越权复用。
package server

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"strings"

	"github.com/Cthaat/NekoTribe/backend-go/contracts"
)

// privateMediaBindingQueries 映射 contracts.MediaPrivateBind 契约中的三类私密绑定校验 SQL。
type privateMediaBindingQueries struct {
	Chat     string `json:"chat"`
	Post     string `json:"post"`
	Retained string `json:"retained"`
}

// privateMediaBinding 在包初始化时加载并校验私密媒体绑定契约，契约不完整时立即 panic 阻断不安全启动。
var privateMediaBinding = func() privateMediaBindingQueries {
	var queries privateMediaBindingQueries
	if json.Unmarshal(contracts.MediaPrivateBind, &queries) != nil ||
		queries.Chat == "" || queries.Post == "" || queries.Retained == "" {
		panic("invalid private media bind contract")
	}
	return queries
}()

// postMediaBindingScope 将帖子可见性映射为允许绑定的私密媒体作用域；
// 仅 private/followers/mentioned 帖子允许绑定 "post" 作用域私密媒体，公开帖子返回空串以拒绝私密附件。
func postMediaBindingScope(visibility string) string {
	switch visibility {
	case "private", "followers", "mentioned":
		return "post"
	default:
		return ""
	}
}

// Check private attachment eligibility after locking the asset row. Public
// assets use the legacy table layout, which has no access_scope column.
// checkPrivateMediaBinding 在锁定媒体资产行后的事务中校验私密附件绑定资格：
// 非 private/ 路径的公开资产直接放行；私密资产须先匹配目标作用域前缀，再执行契约 SQL 核验所有权/状态，
// 最后通过 directAssetLinked 确认未被私信直连表占用；任意不满足统一返回调用方指定的 unavailable 业务错误。
func checkPrivateMediaBinding(ctx context.Context, tx *sql.Tx, key, scope string, media sql.NamedArg, postID int64, unavailable error) error {
	// 按首段目录识别私密存储对象，兼容不包含 access_scope 列的旧公开资产表布局。
	first, _, _ := strings.Cut(strings.ReplaceAll(key, `\`, "/"), "/")
	if !strings.EqualFold(first, "private") {
		return nil
	}
	if _, err := normalizePrivateMediaStorageKey(key, scope); err != nil {
		return unavailable
	}
	query, args := privateMediaBinding.Chat, []any{media}
	if scope == "post" {
		query = privateMediaBinding.Post
		args = append(args, sql.Named("post_id", postID))
	}
	var permitted int
	err := tx.QueryRowContext(ctx, query, args...).Scan(&permitted)
	// 记录不存在或私密 schema 未部署均映射为 unavailable，避免暴露底层表结构或他人媒体存在性。
	if errors.Is(err, sql.ErrNoRows) || (err != nil && privateMediaSchemaMissing(err)) {
		return unavailable
	}
	if err != nil {
		return errSessionStore
	}
	if permitted != 1 {
		return unavailable
	}
	// 防止已在私信直连附件表中占用的私密资产被重复绑定到其他消息或帖子。
	linked, err := directAssetLinked(ctx, tx, media)
	if err != nil {
		return err
	}
	if linked {
		return unavailable
	}
	return nil
}

// rejectRetainedPrivatePostMedia 在帖子改为公开等不允许携带私密媒体的更新事务中，
// 检查目标帖子是否仍残留私密附件，若存在则返回 errPostUpdateMedia 阻止私密内容外泄。
func rejectRetainedPrivatePostMedia(ctx context.Context, tx *sql.Tx, postID int64) error {
	var found int
	err := tx.QueryRowContext(ctx, privateMediaBinding.Retained, sql.Named("post_id", postID)).Scan(&found)
	if errors.Is(err, sql.ErrNoRows) {
		return nil
	}
	if err != nil {
		return errSessionStore
	}
	return errPostUpdateMedia
}
