// 本文件实现普通帖子主体及其关联信息（作者、媒体、标签、@提及）的 Oracle 只读仓储查询、行扫描器与浏览量计数。
// 其中的 postDetailSQL 投影列同时被 post_list.go 复用，因此列清单顺序与 scanPost 强绑定。
package server

import (
	"context"
	"database/sql"
	"errors"
)

// 帖子详情与关联数据的基础 SQL；postDetailSQL 通过 v_post_feed_item 与 fn_can_view_post 统一约束可见性。
const postDetailSQL = `SELECT v.post_id,v.author_id,DBMS_LOB.SUBSTR(v.content,4000,1),v.post_type,v.visibility,v.language,v.location,v.reply_to_post_id,v.repost_of_post_id,v.quoted_post_id,v.likes_count,v.comments_count,v.replies_count,v.retweets_count,v.views_count,v.engagement_score,CASE WHEN EXISTS (SELECT 1 FROM n_post_likes pl WHERE pl.post_id=v.post_id AND pl.user_id=:viewer_id) THEN 1 ELSE 0 END,CASE WHEN EXISTS (SELECT 1 FROM n_post_bookmarks pb WHERE pb.post_id=v.post_id AND pb.user_id=:viewer_id) THEN 1 ELSE 0 END,v.created_at,v.updated_at FROM v_post_feed_item v WHERE fn_can_view_post(:viewer_id,v.post_id)=1 AND v.post_id=:post_id`
const postMediaSQL = `SELECT ma.media_id,ma.media_type,ma.file_name,ma.public_url,ma.file_size,ma.mime_type,ma.width,ma.height,ma.duration,ma.thumbnail_url,ma.alt_text,ma.description,ma.status,ma.created_at FROM n_post_media pm JOIN n_media_assets ma ON ma.media_id=pm.media_id WHERE pm.post_id=:post_id ORDER BY pm.sort_order`
const postTagsSQL = `SELECT t.name FROM n_post_tags pt JOIN n_tags t ON t.tag_id=pt.tag_id WHERE pt.post_id=:post_id ORDER BY t.name`
const postMentionsSQL = `SELECT u.user_id,u.username,u.avatar_url,u.display_name,u.bio,u.location,u.website,u.is_verified,u.followers_count,u.following_count,u.posts_count,u.likes_count,fn_get_user_relationship(:viewer_id,u.user_id) AS relation FROM n_post_mentions pm JOIN v_user_profile_public u ON u.user_id=pm.mentioned_user_id WHERE pm.post_id=:post_id ORDER BY u.username`
const incrementPostViewsSQL = `UPDATE n_post_stats SET views_count=views_count+1,updated_at=CURRENT_TIMESTAMP WHERE post_id=:post_id`

// 以下辅助函数在 Go 可空指针与 Oracle 绑定值 / sql.Null* 之间做统一转换。
func nullableViewer(v *int64) any {
	if v == nil {
		return nil
	}
	return *v
}
func nullableInt(v sql.NullInt64) *int64 {
	if !v.Valid {
		return nil
	}
	return &v.Int64
}
func nullableFloat(v sql.NullFloat64) *float64 {
	if !v.Valid {
		return nil
	}
	return &v.Float64
}
func nullableString(v sql.NullString) *string {
	// Oracle 将空字符串等同于 NULL，此处统一归一化为 nil。
	if !v.Valid || v.String == "" {
		return nil
	}
	return &v.String
}

// scannerWithExtra 包装底层行扫描器，在标准帖子列之后追加额外目标变量（如分页查询的 ROW_NUMBER 列）。
type scannerWithExtra struct {
	row   interface{ Scan(...any) error }
	extra []any
}

func (s scannerWithExtra) Scan(values ...any) error {
	return s.row.Scan(append(values, s.extra...)...)
}

// scanPostWithExtra 复用 scanPost 解析帖子核心列，同时消费尾随的附加投影列。
func scanPostWithExtra(row interface{ Scan(...any) error }, viewer *int64, extra ...any) (PostDetail, bool, error) {
	return scanPost(scannerWithExtra{row: row, extra: extra}, viewer)
}

// scanPost 将 postDetailSQL 的 20 个投影列组装为 PostDetail，并计算当前查看者的点赞/收藏/可删除状态。
// 行不存在时返回 (PostDetail{}, false, nil)，其余扫描异常映射为 errSessionStore。
func scanPost(row interface{ Scan(...any) error }, viewer *int64) (PostDetail, bool, error) {
	var p PostDetail
	var author int64
	var content, kind, visibility, language, location sql.NullString
	var reply, repost, quoted sql.NullInt64
	var likes, comments, replies, retweets, views, score sql.NullFloat64
	var liked, bookmark sql.NullInt64
	var created, updated sql.NullTime
	err := row.Scan(&p.PostID, &author, &content, &kind, &visibility, &language, &location, &reply, &repost, &quoted, &likes, &comments, &replies, &retweets, &views, &score, &liked, &bookmark, &created, &updated)
	if errors.Is(err, sql.ErrNoRows) {
		return PostDetail{}, false, nil
	}
	if err != nil {
		return PostDetail{}, false, errSessionStore
	}
	p.Author.UserID = author
	p.Content = content.String
	p.PostType = kind.String
	p.Visibility = visibility.String
	p.Language = language.String
	p.Location = location.String
	p.ReplyToPostID = nullableInt(reply)
	p.RepostOfPostID = nullableInt(repost)
	p.QuotedPostID = nullableInt(quoted)
	p.Stats = PostStats{LikesCount: likes.Float64, CommentsCount: comments.Float64, RepliesCount: replies.Float64, RetweetsCount: retweets.Float64, ViewsCount: views.Float64, EngagementScore: score.Float64}
	p.ViewerState = PostViewerState{IsLiked: liked.Int64 == 1, IsBookmarked: bookmark.Int64 == 1, CanDelete: viewer != nil && *viewer == author}
	if d := profileDate(created); d != nil {
		p.CreatedAt = *d
	}
	if d := profileDate(updated); d != nil {
		p.UpdatedAt = *d
	}
	return p, true, nil
}
// ReadVisiblePost 读取单条对当前 viewer 可见的帖子基础信息。
func (s OracleSessions) ReadVisiblePost(ctx context.Context, viewer *int64, id int64) (PostDetail, bool, error) {
	row := s.DB.QueryRowContext(ctx, postDetailSQL, sql.Named("viewer_id", nullableViewer(viewer)), sql.Named("post_id", id))
	return scanPost(row, viewer)
}

// ReadPostAuthor 按 viewer 视角读取帖子作者的公开资料与关系状态。
func (s OracleSessions) ReadPostAuthor(ctx context.Context, viewer *int64, id int64) (PublicUser, bool, error) {
	return s.publicProfile(ctx, nullableViewer(viewer), id)
}

// ReadPostMedia 读取帖子按 sort_order 排序的关联媒体资产列表。
func (s OracleSessions) ReadPostMedia(ctx context.Context, id int64) ([]PostMedia, error) {
	return readPostMedia(ctx, s.DB, id)
}

// readPostMedia 通过统一媒体投影查询帖子关联媒体，自动适配私有媒体预览扩展列。
func readPostMedia(ctx context.Context, db interface {
	QueryContext(context.Context, string, ...any) (*sql.Rows, error)
}, id int64) ([]PostMedia, error) {
	rows, err := queryMediaProjection(ctx, db, postMediaSQL, sql.Named("post_id", id))
	if err != nil {
		return nil, errSessionStore
	}
	items := []PostMedia{}
	for rows.Next() {
		p, err := scanPreviewMedia(ctx, rows)
		if err != nil {
			_ = rows.Close()
			return nil, errSessionStore
		}
		items = append(items, p)
	}
	readErr := rows.Err()
	closeErr := rows.Close()
	if readErr != nil || closeErr != nil {
		return nil, errSessionStore
	}
	return items, nil
}

// scanPostMedia 扫描单条媒体记录，支持调用方通过 prefix 传入前置列（如按 post_id 批量归组时）。
func scanPostMedia(row notificationScanner, prefix ...any) (PostMedia, error) {
	var p PostMedia
	var kind, name, public, mime, thumb, alt, desc, status sql.NullString
	var size sql.NullInt64
	var width, height, duration sql.NullFloat64
	var created sql.NullTime
	if err := row.Scan(append(prefix, &p.MediaID, &kind, &name, &public, &size, &mime, &width, &height, &duration, &thumb, &alt, &desc, &status, &created)...); err != nil {
		return PostMedia{}, err
	}
	p.MediaType = kind.String
	p.FileName = name.String
	p.PublicURL = public.String
	p.FileSize = size.Int64
	p.MIMEType = mime.String
	p.Width = nullableFloat(width)
	p.Height = nullableFloat(height)
	p.Duration = nullableFloat(duration)
	p.ThumbnailURL = nullableString(thumb)
	p.AltText = nullableString(alt)
	p.Description = nullableString(desc)
	p.Status = status.String
	if d := profileDate(created); d != nil {
		p.CreatedAt = *d
	}
	return p, nil
}
// ReadPostTags 读取帖子绑定的全部标签名称（按字典序排列）。
func (s OracleSessions) ReadPostTags(ctx context.Context, id int64) ([]string, error) {
	rows, err := s.DB.QueryContext(ctx, postTagsSQL, sql.Named("post_id", id))
	if err != nil {
		return nil, errSessionStore
	}
	items := []string{}
	for rows.Next() {
		var name sql.NullString
		if rows.Scan(&name) != nil {
			_ = rows.Close()
			return nil, errSessionStore
		}
		items = append(items, name.String)
	}
	readErr := rows.Err()
	closeErr := rows.Close()
	if readErr != nil || closeErr != nil {
		return nil, errSessionStore
	}
	return items, nil
}

// ReadPostMentions 读取帖子中 @提及用户的公开资料及与 viewer 的社交关系；在线状态默认置为 offline。
func (s OracleSessions) ReadPostMentions(ctx context.Context, viewer *int64, id int64) ([]PublicUser, error) {
	rows, err := s.DB.QueryContext(ctx, postMentionsSQL, sql.Named("viewer_id", nullableViewer(viewer)), sql.Named("post_id", id))
	if err != nil {
		return nil, errSessionStore
	}
	items := []PublicUser{}
	for rows.Next() {
		var v PublicUser
		var username, avatar, display, bio, location, website, relation sql.NullString
		var verified, followers, following, posts, likes sql.NullInt64
		if rows.Scan(&v.UserID, &username, &avatar, &display, &bio, &location, &website, &verified, &followers, &following, &posts, &likes, &relation) != nil {
			_ = rows.Close()
			return nil, errSessionStore
		}
		v.Username = username.String
		v.AvatarURL = avatar.String
		v.DisplayName = display.String
		v.Bio = bio.String
		v.Location = location.String
		v.Website = website.String
		v.IsVerified = verified.Int64
		v.FollowersCount = followers.Int64
		v.FollowingCount = following.Int64
		v.PostsCount = posts.Int64
		v.LikesCount = likes.Int64
		rel := relation.String
		if !relation.Valid {
			rel = "none"
		}
		v.Relationship = SelfRelationship{IsSelf: rel == "self", IsFollowing: rel == "following" || rel == "mutual_follow", IsBlocked: rel == "blocked_by", IsBlocking: rel == "blocking", Relation: rel}
		v.OnlineStatus = "offline"
		items = append(items, v)
	}
	readErr := rows.Err()
	closeErr := rows.Close()
	if readErr != nil || closeErr != nil {
		return nil, errSessionStore
	}
	return items, nil
}

// IncrementPostViews 原子递增帖子浏览量统计。
func (s OracleSessions) IncrementPostViews(ctx context.Context, id int64) error {
	_, err := s.execute(ctx, incrementPostViewsSQL, sql.Named("post_id", id))
	return err
}
