// 本文件实现帖子发布的 Oracle 原子写入事务（CreatePostAtomic）及媒体加锁、去重辅助逻辑。
// 核心事务范围：权限校验 -> 条件化插入 n_posts -> 按升序行锁校验并绑定最多 4 个媒体（含私有媒体可见域校验）->
// MERGE 并关联最多 20 个标签 -> 关联最多 50 个 @提及 -> 写入可选投票与长文 Markdown；通知与详情回读均在事务外执行。
package server

import (
	"context"
	"database/sql"
	"errors"
	"slices"
	"strings"
)

// 发帖事务阶段的领域哨兵错误：引用原帖不可见、媒体不可用/归属不符、内部入参非法、正文与媒体全空。
var (
	errPostReferenceUnavailable = errors.New("post reference unavailable")
	errPostMediaUnavailable     = errors.New("post media unavailable")
	errPostCreateInvalid        = errors.New("post create input invalid")
	errPostContentEmpty         = errors.New("post content empty")
)

// PostCreateInput 表示已完成 HTTP 层解析的发帖内部入参；本事务仅负责数据落库，不触发通知派发。
// PostCreateInput is an internal, already parsed request; no notification is sent by this transaction.
type PostCreateInput struct {
	Content, Visibility, Location               string
	ReplyToPostID, RepostOfPostID, QuotedPostID *int64
	MediaIDs                                    []float64
	Tags                                        []string
	Mentions                                    []float64
	Poll                                        *postPollCreation
	Markdown                                    *string
}

// 发帖主记录、媒体绑定/加锁、标签大小写不敏感 MERGE/关联以及 @提及关联 SQL。
const insertPostAtomicSQL = `INSERT INTO n_posts (post_id,author_id,content,post_type,reply_to_post_id,repost_of_post_id,quoted_post_id,visibility,language,location) SELECT :post_id,:author_id,:content,:post_type,:reply_to_post_id,:repost_of_post_id,:quoted_post_id,:visibility,'zh',:location FROM dual`
const insertPostMediaAtomicSQL = `INSERT INTO n_post_media (post_id,media_id,sort_order) SELECT :post_id,media_id,:sort_order FROM n_media_assets WHERE media_id=:media_id AND owner_user_id=:user_id AND status IN ('uploaded','processing','ready')`
const lockPostMediaSQL = `SELECT media_id,storage_key FROM n_media_assets WHERE media_id=:media_id AND owner_user_id=:user_id AND status IN ('uploaded','processing','ready') FOR UPDATE`
const mergePostTagAtomicSQL = `MERGE INTO n_tags t USING (SELECT :name AS name, LOWER(:name) AS name_lower FROM dual) src ON (t.name_lower=src.name_lower) WHEN NOT MATCHED THEN INSERT (tag_id,name,name_lower) VALUES (seq_tag_id.NEXTVAL,src.name,src.name_lower)`
const attachPostTagAtomicSQL = `INSERT INTO n_post_tags (post_id,tag_id) SELECT :post_id,tag_id FROM n_tags WHERE name_lower=LOWER(:name) AND NOT EXISTS (SELECT 1 FROM n_post_tags WHERE post_id=:post_id AND tag_id=n_tags.tag_id)`
const attachPostMentionAtomicSQL = `INSERT INTO n_post_mentions (post_id,mentioned_user_id) SELECT :post_id,user_id FROM n_users WHERE user_id=:user_id AND NOT EXISTS (SELECT 1 FROM n_post_mentions WHERE post_id=:post_id AND mentioned_user_id=:user_id)`

// postCreation 保存经过二次防御性校验与归类后的待写发帖上下文（post_type、唯一引用原帖与去重截断后的媒体列表）。
type postCreation struct {
	PostCreateInput
	kind   string
	source *int64
	media  []float64
}

// preparePostCreation 在进入数据库前再次校验业务不变量（复用于普通发帖与草稿发布）：
// 推导 post_type（post/reply/repost/quote）、截断唯一媒体上限 4 个、限制投票/长文仅可用于普通帖，并保证非转发帖非空。
func preparePostCreation(user int64, input PostCreateInput) (postCreation, error) {
	if user <= 0 {
		return postCreation{}, errPostCreateInvalid
	}
	if input.Visibility == "" {
		input.Visibility = "public"
	}
	switch input.Visibility {
	case "public", "followers", "mentioned", "private":
	default:
		return postCreation{}, errPostCreateInvalid
	}
	kind := "post"
	var source *int64
	for _, ref := range []struct {
		id   *int64
		kind string
	}{{input.ReplyToPostID, "reply"}, {input.RepostOfPostID, "repost"}, {input.QuotedPostID, "quote"}} {
		if ref.id != nil {
			if source != nil || *ref.id <= 0 || *ref.id > 9007199254740991 {
				return postCreation{}, errPostCreateInvalid
			}
			source = ref.id
			kind = ref.kind
		}
	}
	media := uniquePostIDs(input.MediaIDs, 4)
	if input.Poll != nil && kind != "post" {
		return postCreation{}, errPostPollInvalid
	}
	if input.Markdown != nil && kind != "post" {
		return postCreation{}, errPostMarkdownInvalid
	}
	if kind != "repost" && strings.TrimFunc(input.Content, jsTrimSpace) == "" && len(media) == 0 {
		return postCreation{}, errPostContentEmpty
	}
	return postCreation{PostCreateInput: input, kind: kind, source: source, media: media}, nil
}

// reserveID 在预检查引用原帖可见后从 seq_post_id 分配新帖主键，避免不可见引用白白消耗序列号。
func (input postCreation) reserveID(ctx context.Context, db publicProfileQueryer, user int64) (int64, error) {
	if input.source != nil {
		var found int64
		err := db.QueryRowContext(ctx, bookmarkVisibilitySQL, sql.Named("post_id", *input.source), sql.Named("user_id", user)).Scan(&found)
		if errors.Is(err, sql.ErrNoRows) {
			return 0, errPostReferenceUnavailable
		}
		if err != nil {
			return 0, errSessionStore
		}
	}
	var id int64
	if err := db.QueryRowContext(ctx, `SELECT seq_post_id.NEXTVAL FROM dual`).Scan(&id); err != nil {
		return 0, errSessionStore
	}
	return id, nil
}

// CreatePostAtomic 在独占连接事务内一次性提交帖子及其关联关系（媒体、标签、提及、投票、长文），
// 事务前先校验扩展功能 Schema 并申请 post_id；回滚或归还连接失败时均收敛为 errSessionStore。
// CreatePostAtomic commits a post and its relationships once. Notifications and reads follow outside this transaction.
func (s OracleSessions) CreatePostAtomic(ctx context.Context, user int64, input PostCreateInput) (id int64, err error) {
	creation, err := preparePostCreation(user, input)
	if err != nil {
		return 0, err
	}
	conn, e := s.DB.Conn(ctx)
	if e != nil {
		return 0, errSessionStore
	}
	defer func() {
		if conn.Close() != nil {
			id = 0
			err = errSessionStore
		}
	}()
	// 若附带投票或长文，先校验对应扩展表结构与策略就绪，避免开启事务后才失败。
	if err := checkPostCreationExtras(ctx, conn, input.Poll, input.Markdown); err != nil {
		return 0, err
	}
	if id, e = creation.reserveID(ctx, conn, user); e != nil {
		return 0, e
	}
	tx, e := conn.BeginTx(ctx, nil)
	if e != nil {
		return 0, errSessionStore
	}
	committed := false
	defer func() {
		if !committed {
			if e := tx.Rollback(); e != nil && !errors.Is(e, sql.ErrTxDone) {
				id = 0
				err = errSessionStore
			}
		}
	}()
	if err := creation.write(ctx, tx, user, id); err != nil {
		return 0, err
	}
	if e = tx.Commit(); e != nil {
		return 0, errSessionStore
	}
	committed = true
	return id, nil
}

// write 在已开启事务内顺序写入帖子主表、加锁并绑定媒体、合并关联标签、关联提及以及可选投票与长文内容。
func (input postCreation) write(ctx context.Context, tx *sql.Tx, user, id int64) error {
	if err := checkPublishAccess(ctx, tx, user); err != nil {
		return err
	}
	query := insertPostAtomicSQL
	binds := []any{sql.Named("post_id", id), sql.Named("author_id", user), sql.Named("content", nullablePostString(input.Content)), sql.Named("post_type", input.kind), sql.Named("reply_to_post_id", input.ReplyToPostID), sql.Named("repost_of_post_id", input.RepostOfPostID), sql.Named("quoted_post_id", input.QuotedPostID), sql.Named("visibility", input.Visibility), sql.Named("location", nullablePostString(input.Location))}
	// 存在引用原帖时在 INSERT 语句内再次附加未删除且可见的 WHERE 守卫，防并发删帖/改隐私竞态。
	if input.source != nil {
		query += ` WHERE EXISTS (SELECT 1 FROM n_posts p WHERE p.post_id=:source_post_id AND p.is_deleted=0 AND fn_can_view_post(:author_id,p.post_id)=1)`
		binds = append(binds, sql.Named("source_post_id", *input.source))
	}
	n, e := postTxExecute(ctx, tx, query, binds...)
	if e != nil {
		return e
	}
	if n == 0 {
		return errPostReferenceUnavailable
	}
	if n != 1 {
		return errSessionStore
	}
	// 先按有序行锁校验全部媒体归属与私有媒体可见域绑定约束，再按前端原始顺序写入 sort_order。
	if err := lockPostMedia(ctx, tx, user, id, input.Visibility, input.media, errPostMediaUnavailable); err != nil {
		return err
	}
	for i, mediaID := range input.media {
		n, e = postTxExecute(ctx, tx, insertPostMediaAtomicSQL, sql.Named("post_id", id), sql.Named("media_id", mediaID), sql.Named("sort_order", i+1), sql.Named("user_id", user))
		if e != nil {
			return e
		}
		if n != 1 {
			return errPostMediaUnavailable
		}
	}
	for _, tag := range uniquePostTags(input.Tags) {
		if _, e = postTxExecute(ctx, tx, mergePostTagAtomicSQL, sql.Named("name", tag)); e != nil {
			return e
		}
		if _, e = postTxExecute(ctx, tx, attachPostTagAtomicSQL, sql.Named("post_id", id), sql.Named("name", tag)); e != nil {
			return e
		}
	}
	for _, mentioned := range uniquePostIDs(input.Mentions, 50) {
		if _, e = postTxExecute(ctx, tx, attachPostMentionAtomicSQL, sql.Named("post_id", id), sql.Named("user_id", mentioned)); e != nil {
			return e
		}
	}
	if input.Poll != nil {
		if err := insertPostPoll(ctx, tx, postPollTarget{post: id}, input.Poll); err != nil {
			return err
		}
	}
	if input.Markdown != nil {
		if err := insertPostMarkdown(ctx, tx, id, false, *input.Markdown); err != nil {
			return err
		}
	}
	return nil
}

// lockPostMedia 将待绑定媒体 ID 副本升序排序后逐一加 FOR UPDATE 行锁（避免多事务交错加锁死锁），
// 同时核验媒体归属当前用户、状态合法，且私有媒体绑定范围与当前帖子可见性不冲突。
func lockPostMedia(ctx context.Context, tx *sql.Tx, user, postID int64, visibility string, mediaIDs []float64, unavailable error) error {
	ordered := slices.Clone(mediaIDs)
	slices.Sort(ordered)
	scope := postMediaBindingScope(visibility)
	for _, id := range ordered {
		var found int64
		var key sql.NullString
		media := sql.Named("media_id", id)
		err := tx.QueryRowContext(ctx, lockPostMediaSQL, media, sql.Named("user_id", user)).Scan(&found, &key)
		if errors.Is(err, sql.ErrNoRows) {
			return unavailable
		}
		if err != nil {
			return errSessionStore
		}
		if err := checkPrivateMediaBinding(ctx, tx, key.String, scope, media, postID, unavailable); err != nil {
			return err
		}
	}
	return nil
}

// postTxExecute 在事务上执行 DML 语句并返回受影响行数，将驱动错误统一包装为 errSessionStore。
func postTxExecute(ctx context.Context, tx *sql.Tx, query string, args ...any) (int64, error) {
	result, err := tx.ExecContext(ctx, query, args...)
	if err != nil {
		return 0, errSessionStore
	}
	n, err := result.RowsAffected()
	if err != nil {
		return 0, errSessionStore
	}
	return n, nil
}

// nullablePostString 将空字符串转为 SQL NULL，供 Oracle 可空字段绑定使用。
func nullablePostString(value string) any {
	if value == "" {
		return nil
	}
	return value
}

// uniquePostIDs 保序去重数值 ID 切片并在达到上限 limit（如媒体 4 个、提及 50 个）时截断。
func uniquePostIDs(values []float64, limit int) []float64 {
	out := make([]float64, 0, limit)
	seen := make(map[float64]bool)
	for _, value := range values {
		if !seen[value] {
			seen[value] = true
			out = append(out, value)
			if len(out) == limit {
				break
			}
		}
	}
	return out
}

// uniquePostTags 剥离每个标签首尾 JS 空白与前导 '#' 号，保序去重并最多保留 20 个有效标签。
func uniquePostTags(values []string) []string {
	out := make([]string, 0, 20)
	seen := make(map[string]bool)
	for _, value := range values {
		value = strings.TrimFunc(value, jsTrimSpace)
		value = strings.TrimFunc(strings.TrimPrefix(value, "#"), jsTrimSpace)
		if value != "" && !seen[value] {
			seen[value] = true
			out = append(out, value)
			if len(out) == 20 {
				break
			}
		}
	}
	return out
}
