// 本文件负责帖子编辑事务中的修订历史变更判定与数据库内 CLOB 快照归档。
// 上游由 post_update_transaction.go 在持有帖子行锁时调用，确保仅在正文或长文发生实质改动时生成新修订版本。
package server

import (
	"context"
	"database/sql"
	"errors"
)

// postRevisionMarkdownPresenceSQL 用于检测可选表 N_POST_MARKDOWN 是否存在于当前 Schema。
var postRevisionMarkdownPresenceSQL = optionalSchemaPresenceSQL("'N_POST_MARKDOWN'")

// postRevisionMarkdownTable 检查 N_POST_MARKDOWN 表及其迁移契约状态：
// 未安装且无迁移记录时返回 (false, nil)；若表结构半迁移或契约不符则返回 errPostRevisionsUnavailable 阻断归档。
func postRevisionMarkdownTable(ctx context.Context, q schemaQueryer) (bool, error) {
	objects, recorded, err := optionalSchemaPresence(ctx, q, postRevisionMarkdownPresenceSQL, "t25-post-markdown")
	if err == nil && len(objects) == 0 && !recorded {
		return false, nil
	}
	if err != nil || len(objects) != 1 || schemaText(objects[0]["OBJECT_TYPE"]) != "TABLE" ||
		checkPostMarkdownSchema(ctx, q) != nil {
		return false, errPostRevisionsUnavailable
	}
	return true, nil
}

// postRevisionChange 记录编辑前读取到的旧正文/旧长文及是否存在实质文本变更。
type postRevisionChange struct {
	content  sql.NullString
	markdown *string
	changed  bool
}

// planPostRevision 在更新写入前校验修订历史 Schema、读取当前正文与可选长文，判断是否需要归档旧版本。
func planPostRevision(ctx context.Context, tx *sql.Tx, id int64, input PostUpdateInput, cfg postRevisionsConfig) (postRevisionChange, error) {
	var change postRevisionChange
	if err := readyPostRevisions(ctx, tx, cfg); err != nil {
		return change, err
	}
	if err := tx.QueryRowContext(ctx, `SELECT content FROM n_posts WHERE post_id=:post_id`, sql.Named("post_id", id)).Scan(&change.content); err != nil {
		return change, errPostRevisionsUnavailable
	}
	// 本次编辑未涉及正文与长文（例如仅改可见性/位置/标签）时无需读取长文表或生成修订记录。
	if input.Content == nil && input.markdown == nil {
		return change, nil
	}
	hasMarkdown, err := postRevisionMarkdownTable(ctx, tx)
	if err != nil {
		return change, err
	}
	// 请求试图修改长文但长文表未部署，拒绝提交以防修订历史与实际数据不一致。
	if !hasMarkdown && input.markdown != nil {
		return change, errPostRevisionsUnavailable
	}
	if hasMarkdown {
		var body string
		err := tx.QueryRowContext(ctx, `SELECT markdown_body FROM n_post_markdown WHERE post_id=:post_id`,
			sql.Named("post_id", id)).Scan(&body)
		switch {
		case err == nil:
			change.markdown = &body
		case !errors.Is(err, sql.ErrNoRows):
			return change, errPostRevisionsUnavailable
		}
	}
	change.changed = postRevisionBodyChanged(change.content, change.markdown, input)
	return change, nil
}

// postRevisionBodyChanged 比对新旧正文与长文是否发生实质变化；空正文按 Oracle NULL 语义等价处理。
func postRevisionBodyChanged(oldContent sql.NullString, oldMarkdown *string, input PostUpdateInput) bool {
	if input.Content != nil {
		body := *input.Content
		next := sql.NullString{String: body, Valid: body != ""}
		if next != oldContent {
			return true
		}
	}
	if input.markdown == nil {
		return false
	}
	next := input.markdown.body
	if next == nil || oldMarkdown == nil {
		return next != oldMarkdown
	}
	return *next != *oldMarkdown
}

// The caller holds the post row lock. Copy both LOBs inside Oracle so archive
// size and encoding cannot depend on the preview query or VARCHAR bind limits.
// archivePostRevision 在 Oracle 内部直接将旧版 content 与可选 markdown_body 拷贝写入 n_post_revisions，
// 版本号取 post_revision_seq+1 并校验未超过安全上限，规避应用层 VARCHAR 绑定大小限制。
func archivePostRevision(ctx context.Context, tx *sql.Tx, id int64, hasMarkdown bool) error {
	markdown := "TO_CLOB(NULL)"
	if hasMarkdown {
		markdown = "(SELECT m.markdown_body FROM n_post_markdown m WHERE m.post_id=p.post_id)"
	}
	const upper = "999999999999999"
	statement := `INSERT INTO n_post_revisions (post_id,revision_no,content,markdown,archived_at)
SELECT p.post_id,p.post_revision_seq+1,p.content,` + markdown + "," + revisionUTC + `
FROM n_posts p WHERE p.post_id=:post_id AND p.post_revision_seq>=0 AND p.post_revision_seq<` + upper
	if err := writeOneChatRow(ctx, tx, statement, sql.Named("post_id", id)); err != nil {
		return errPostRevisionsUnavailable
	}
	return nil
}
