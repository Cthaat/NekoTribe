// 本文件实现普通帖子编辑的 Oracle 单事务原子更新。
// 在同一事务内依次串行执行发布权限检查、帖子行锁、修订历史归档、私有媒体可见性守卫、
// 非空内容约束以及主表和媒体/标签/@提及/长文副表的全量同步，保证并发编辑与审计历史强一致。
package server

import (
	"context"
	"database/sql"
	"errors"
	"strings"
)

// 帖子更新事务特有的业务哨兵错误：分别表示越权修改他人帖子及引用不可用/无权媒体附件。
var errPostUpdateNotOwner = errors.New("post update not owner")
var errPostUpdateMedia = errors.New("post update media unavailable")

// UpdatePostAtomic 在单次 Oracle 事务中原子更新普通帖及其全部关联子表：
// - 通过 FOR UPDATE 锁定主表行防止并发编辑覆盖与修订序号冲突；
// - 正文或长文发生实质变化时先归档旧版到 n_post_revisions 并递增 post_revision_seq；
// - 任一步骤失败或连接/回滚异常均会安全回滚并向上返回错误。
func (s OracleSessions) UpdatePostAtomic(ctx context.Context, user, id int64, input PostUpdateInput) (err error) {
	if user <= 0 || id <= 0 || user > 9007199254740991 || id > 9007199254740991 {
		return errSessionStore
	}
	conn, e := s.DB.Conn(ctx)
	if e != nil {
		return errSessionStore
	}
	defer func() {
		if conn.Close() != nil {
			err = errSessionStore
		}
	}()
	tx, e := conn.BeginTx(ctx, nil)
	if e != nil {
		return errSessionStore
	}
	committed := false
	defer func() {
		if !committed {
			if e := tx.Rollback(); e != nil && !errors.Is(e, sql.ErrTxDone) {
				err = errSessionStore
			}
		}
	}()
	// 先校验账号当前是否具备发帖/编辑资格（拦截封禁或禁言用户）。
	if err := checkPublishAccess(ctx, tx, user); err != nil {
		return err
	}
	var owner, deleted int64
	var kind string
	var content, visibility sql.NullString
	// 对目标帖子主行加排他锁，串行化并发编辑与合规擦除操作。
	e = tx.QueryRowContext(ctx, `SELECT author_id,is_deleted,post_type,DBMS_LOB.SUBSTR(content,4000,1) AS content,visibility FROM n_posts WHERE post_id=:post_id FOR UPDATE`, sql.Named("post_id", id)).Scan(&owner, &deleted, &kind, &content, &visibility)
	if errors.Is(e, sql.ErrNoRows) {
		return errPostReferenceUnavailable
	}
	if e != nil {
		return errSessionStore
	}
	if deleted == 1 {
		return errPostReferenceUnavailable
	}
	if owner != user {
		return errPostUpdateNotOwner
	}
	// 长文附件仅支持挂载在原发普通帖（post_type='post'）上，且需确认长文表已部署。
	if input.markdown != nil {
		if kind != "post" {
			return errPostMarkdownInvalid
		}
		if err := checkPostMarkdownSchema(ctx, tx); err != nil {
			return err
		}
	}
	var revision postRevisionChange
	// 开启修订历史时读取完整 CLOB 与长文快照以精确判断是否发生变更，避免受前 4000 字符预览截断影响。
	if cfg, _ := ctx.Value(postRevisionsContext{}).(postRevisionsConfig); cfg.enabled && kind == "post" {
		var err error
		revision, err = planPostRevision(ctx, tx, id, input, cfg)
		if err != nil {
			return err
		}
		content = revision.content
	}
	nextContent := content.String
	if input.Content != nil {
		nextContent = *input.Content
	}
	nextVisibility := visibility.String
	if input.Visibility != nil {
		nextVisibility = *input.Visibility
	}
	// 当帖子切换为 public 且未替换媒体列表时，校验保留的既有附件中不包含私有媒体。
	if input.MediaIDs == nil && input.Visibility != nil && nextVisibility == "public" {
		if err := rejectRetainedPrivatePostMedia(ctx, tx, id); err != nil {
			return err
		}
	}
	var mediaCount int
	var mediaIDs []float64
	if input.MediaIDs != nil {
		mediaIDs = uniquePostIDs(*input.MediaIDs, 4)
		mediaCount = len(mediaIDs)
	} else if tx.QueryRowContext(ctx, `SELECT COUNT(*) FROM n_post_media WHERE post_id=:post_id`, sql.Named("post_id", id)).Scan(&mediaCount) != nil {
		return errSessionStore
	}
	// 除纯转发帖（repost）外，更新后正文与媒体不能同时为空。
	if kind != "repost" && strings.TrimFunc(nextContent, jsTrimSpace) == "" && mediaCount == 0 {
		return errPostContentEmpty
	}
	fields := []string{}
	binds := []interface{}{sql.Named("post_id", id), sql.Named("user_id", user)}
	for _, field := range []struct {
		name  string
		value *string
	}{{"content", input.Content}, {"visibility", input.Visibility}, {"language", input.Language}, {"location", input.Location}} {
		if field.value != nil {
			fields = append(fields, field.name+"=:"+field.name)
			binds = append(binds, sql.Named(field.name, nullablePostString(*field.value)))
		}
	}
	// 必须在覆盖 n_posts 正文和 n_post_markdown 之前把当前版本归档，并同步递增版本号。
	if revision.changed {
		if err := archivePostRevision(ctx, tx, id, revision.markdown != nil); err != nil {
			return err
		}
		fields = append(fields, "post_revision_seq=post_revision_seq+1")
	}
	if len(fields) > 0 || input.MediaIDs != nil || input.Tags != nil || input.Mentions != nil || input.markdown != nil {
		fields = append(fields, "updated_at=CURRENT_TIMESTAMP")
		n, e := postTxExecute(ctx, tx, "UPDATE n_posts SET "+strings.Join(fields, ",")+" WHERE post_id=:post_id AND author_id=:user_id AND is_deleted=0", binds...)
		if e != nil {
			return e
		}
		if n == 0 {
			return errPostReferenceUnavailable
		}
		if n != 1 {
			return errSessionStore
		}
	}
	// 媒体列表采用先加锁校验可见性/所有权，再删旧插新的全量替换策略以保持 sort_order 连续。
	if input.MediaIDs != nil {
		if err := lockPostMedia(ctx, tx, user, id, nextVisibility, mediaIDs, errPostUpdateMedia); err != nil {
			return err
		}
		if _, e := postTxExecute(ctx, tx, `DELETE FROM n_post_media WHERE post_id=:post_id`, sql.Named("post_id", id)); e != nil {
			return e
		}
		for index, media := range mediaIDs {
			n, e := postTxExecute(ctx, tx, insertPostMediaAtomicSQL, sql.Named("post_id", id), sql.Named("user_id", user), sql.Named("media_id", media), sql.Named("sort_order", index+1))
			if e != nil {
				return e
			}
			if n != 1 {
				return errPostUpdateMedia
			}
		}
	}
	// 标签全量替换：先清空旧绑定，再对每个去重标签执行字典表 upsert 后建立关联。
	if input.Tags != nil {
		if _, e := postTxExecute(ctx, tx, `DELETE FROM n_post_tags WHERE post_id=:post_id`, sql.Named("post_id", id)); e != nil {
			return e
		}
		for _, tag := range uniquePostTags(*input.Tags) {
			if _, e := postTxExecute(ctx, tx, mergePostTagAtomicSQL, sql.Named("name", tag)); e != nil {
				return e
			}
			if _, e := postTxExecute(ctx, tx, attachPostTagAtomicSQL, sql.Named("post_id", id), sql.Named("name", tag)); e != nil {
				return e
			}
		}
	}
	// @提及列表全量替换，最多保留去重后的前 50 位有效用户。
	if input.Mentions != nil {
		if _, e := postTxExecute(ctx, tx, `DELETE FROM n_post_mentions WHERE post_id=:post_id`, sql.Named("post_id", id)); e != nil {
			return e
		}
		for _, user := range uniquePostIDs(*input.Mentions, 50) {
			if _, e := postTxExecute(ctx, tx, attachPostMentionAtomicSQL, sql.Named("post_id", id), sql.Named("user_id", user)); e != nil {
				return e
			}
		}
	}
	if input.markdown != nil {
		if err := updatePostMarkdown(ctx, tx, id, *input.markdown); err != nil {
			return err
		}
	}
	if tx.Commit() != nil {
		return errSessionStore
	}
	committed = true
	return nil
}
