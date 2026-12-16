// 本文件实现帖子长文 Markdown 附件的契约加载、输入验证、Schema 可用性检查以及读写持久化。
// 同时支持普通帖与群组帖挂载长文正文，并在读取路径对未部署长文表的旧库环境做安全降级处理。
package server

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"strings"
	"unicode/utf8"

	"github.com/Cthaat/NekoTribe/backend-go/contracts"
)

// postMarkdownPolicy 对应 contracts.PostMarkdown 中的正文最大字节数及读写 SQL 语句集。
type postMarkdownPolicy struct {
	MaxBytes int               `json:"max_markdown_bytes"`
	SQL      map[string]string `json:"sql"`
}

// postMarkdown 在包加载时反序列化并校验长文契约，配置无效时 panic 阻断启动。
var postMarkdown = func() postMarkdownPolicy {
	var policy postMarkdownPolicy
	if json.Unmarshal(contracts.PostMarkdown, &policy) != nil || policy.MaxBytes < 1 {
		panic("invalid post Markdown contract")
	}
	return policy
}()

// 长文附件模块的领域错误，用于区分客户端参数错误与后端 Schema 未就绪（503）。
var (
	errPostMarkdownInvalid     = errors.New("post Markdown input invalid")
	errPostMarkdownUnavailable = errors.New("post Markdown schema unavailable")
)

// postMarkdownEdit 表示对帖子 Markdown 附件的一次编辑指令；body 为 nil 时语义为移除长文。
type postMarkdownEdit struct {
	body *string
}

// parsePostMarkdown 校验 Markdown 输入为合法 UTF-8 非空白字符串，且字节长度不超过契约上限。
func parsePostMarkdown(value any) (*string, error) {
	text, ok := value.(string)
	if !ok || len(text) > postMarkdown.MaxBytes || !utf8.ValidString(text) || strings.TrimFunc(text, jsTrimSpace) == "" {
		return nil, errPostMarkdownInvalid
	}
	return &text, nil
}

// checkPostMarkdownSchema 校验 post-markdown 表结构契约是否已在当前数据库部署完成。
func checkPostMarkdownSchema(ctx context.Context, db schemaQueryer) error {
	var catalog schemaCatalog
	if json.Unmarshal(contracts.PostMarkdownSchemaCatalog, &catalog) != nil ||
		validateFeatureSchema(ctx, db, catalog, "post-markdown") != nil {
		return errPostMarkdownUnavailable
	}
	return nil
}

// checkPostCreationExtras 在发帖或草稿定时前统一校验请求携带的投票与 Markdown 扩展表是否就绪。
func checkPostCreationExtras(ctx context.Context, db schemaQueryer, poll *postPollCreation, markdown *string) error {
	if poll != nil {
		if err := checkPostPollSchema(ctx, db); err != nil {
			return err
		}
	}
	if markdown != nil {
		return checkPostMarkdownSchema(ctx, db)
	}
	return nil
}

// insertPostMarkdown 在发帖事务内写入长文记录，通过互斥绑定 post_id 或 group_post_id 区分归属。
func insertPostMarkdown(ctx context.Context, tx *sql.Tx, post int64, isGroup bool, markdown string) error {
	var postID, groupPostID any
	if isGroup {
		groupPostID = post
	} else {
		postID = post
	}
	return writeOneChatRow(ctx, tx, postMarkdown.SQL["insert"], sql.Named("post_id", postID),
		sql.Named("group_post_id", groupPostID), sql.Named("markdown_body", markdown))
}

// updatePostMarkdown 在编辑普通帖事务中同步更新或删除 Markdown 附件；
// 当原帖此前无长文记录（update 影响 0 行）时自动回退为 insert，实现 upsert 语义。
func updatePostMarkdown(ctx context.Context, tx *sql.Tx, post int64, edit postMarkdownEdit) error {
	id := sql.Named("post_id", post)
	if edit.body == nil {
		removed, err := postTxExecute(ctx, tx, postMarkdown.SQL["remove"], id)
		if err != nil || removed < 0 || removed > 1 {
			return errSessionStore
		}
		return nil
	}
	updated, err := postTxExecute(ctx, tx, postMarkdown.SQL["update"], id, sql.Named("markdown_body", *edit.body))
	if err != nil || updated < 0 || updated > 1 {
		return errSessionStore
	}
	if updated == 0 {
		return insertPostMarkdown(ctx, tx, post, false, *edit.body)
	}
	return nil
}

// readPostMarkdown 读取普通帖或群组帖的 Markdown 长文；无记录返回 (nil, nil)。
// 当库中尚未创建长文表（ORA-00942）且当前连接属主确认无此表时平滑降级为 nil，
// 避免未迁移环境导致普通帖子详情/列表接口整体失败。
func readPostMarkdown(ctx context.Context, db groupDetailQueryer, post int64, isGroup bool) (*string, error) {
	scope := 0
	if isGroup {
		scope = 1
	}
	var body string
	err := db.QueryRowContext(ctx, postMarkdown.SQL["read"], sql.Named("is_group", scope), sql.Named("post_id", post)).Scan(&body)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	// 仅在属主一致且元数据确认表确实未安装时静默降级，防止把权限不足等异常误判为“无长文”。
	if oracleErrorCode(err, "ORA-00942") && schemaOwnerMatches(ctx, db) {
		var present int
		if errors.Is(db.QueryRowContext(ctx, postMarkdown.SQL["present"]).Scan(&present), sql.ErrNoRows) {
			return nil, nil
		}
	}
	if privateMediaSchemaMissing(err) {
		return nil, errPostMarkdownUnavailable
	}
	if err != nil {
		return nil, errSessionStore
	}
	return &body, nil
}

// postMarkdownHydrator 定义帖子详情水合流程读取附加长文的最小接口。
type postMarkdownHydrator interface {
	ReadAttachedPostMarkdown(context.Context, int64) (*string, error)
}

// ReadAttachedPostMarkdown 在独立连接上读取指定普通帖挂载的 Markdown 正文。
func (s OracleSessions) ReadAttachedPostMarkdown(ctx context.Context, post int64) (*string, error) {
	conn, err := s.DB.Conn(ctx)
	if err != nil {
		return nil, errSessionStore
	}
	defer conn.Close()
	return readPostMarkdown(ctx, conn, post, false)
}

// postMarkdownFailure 将 Markdown 领域错误映射为对应的 HTTP 状态码与面向用户的错误消息。
func postMarkdownFailure(err error) *postFailure {
	switch {
	case errors.Is(err, errPostMarkdownUnavailable):
		return &postFailure{503, "长文服务暂不可用"}
	case errors.Is(err, errPostMarkdownInvalid):
		return &postFailure{400, "markdown 参数错误"}
	default:
		return &postFailure{500, "服务器内部错误"}
	}
}
