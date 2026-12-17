package server

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"net/http"
	"strings"

	"github.com/Cthaat/NekoTribe/backend-go/contracts"
	"github.com/Cthaat/NekoTribe/backend-go/internal/auth"
)

var errGroupBookmarksSchema = errors.New("group post bookmarks schema unavailable")

const groupBookmarkTablePresentSQL = "SELECT 1 AS present FROM user_tables WHERE table_name = 'N_GROUP_POST_BOOKMARKS'"
const groupBookmarkExistsSQL = "SELECT 1 AS marked FROM n_group_post_bookmarks WHERE user_id=:user_id AND post_id=:post_id"
const insertGroupBookmarkSQL = `INSERT INTO n_group_post_bookmarks (user_id,group_id,post_id)
SELECT :user_id,:group_id,:post_id FROM dual WHERE NOT EXISTS
(SELECT 1 FROM n_group_post_bookmarks WHERE user_id=:user_id AND post_id=:post_id)`
const deleteGroupBookmarkSQL = "DELETE FROM n_group_post_bookmarks WHERE user_id=:user_id AND group_id=:group_id AND post_id=:post_id"

const myGroupBookmarksSQL = `SELECT total,post_id,group_id,group_name,group_slug,bookmarked_at,
  author_id,content,media_urls,is_pinned,is_announcement,likes_count,comments_count,views_count,created_at,updated_at,is_liked_by_me
FROM (
WITH visible_bookmarks AS (
  SELECT b.post_id,b.group_id,b.created_at AS bookmarked_at,
    g.name AS group_name,g.slug AS group_slug,
    p.author_id,p.content,p.media_urls,p.is_pinned,p.is_announcement,
    p.likes_count,p.comments_count,p.views_count,p.created_at,p.updated_at,
    CASE WHEN EXISTS (SELECT 1 FROM n_group_post_likes l
      WHERE l.post_id=p.post_id AND l.user_id=:viewer_id) THEN 1 ELSE 0 END AS is_liked_by_me,
    ROW_NUMBER() OVER (ORDER BY b.created_at DESC,b.post_id DESC) AS rn
  FROM n_group_post_bookmarks b
  JOIN n_group_posts p ON p.post_id=b.post_id AND p.group_id=b.group_id AND p.is_deleted=0
  JOIN n_groups g ON g.group_id=p.group_id AND g.is_active=1 AND g.is_deleted=0
    AND (g.privacy='public' OR EXISTS (SELECT 1 FROM n_group_members m
      WHERE m.group_id=g.group_id AND m.user_id=:viewer_id AND m.status='active'))
  JOIN n_users post_author ON post_author.user_id=p.author_id AND post_author.is_active=1
  WHERE b.user_id=:viewer_id
    AND NOT EXISTS (SELECT 1 FROM n_user_blocks blk
      WHERE (blk.user_id=:viewer_id AND blk.target_user_id=p.author_id)
         OR (blk.target_user_id=:viewer_id AND blk.user_id=p.author_id))
)
SELECT t.total,r.post_id,r.group_id,r.group_name,r.group_slug,r.bookmarked_at,
  r.author_id,r.content,r.media_urls,r.is_pinned,r.is_announcement,
  r.likes_count,r.comments_count,r.views_count,r.created_at,r.updated_at,r.is_liked_by_me,r.rn
FROM (SELECT COUNT(*) AS total FROM visible_bookmarks) t
LEFT JOIN visible_bookmarks r ON r.rn BETWEEN :start_row AND :end_row
) ORDER BY rn`

type groupPostBookmarkStore interface {
	WriteGroupPostBookmark(context.Context, int64, int64, int64, bool) (map[string]any, error)
	ListMyGroupBookmarks(context.Context, int64, SessionPage, StorageURLPolicy) ([]groupPost, int64, error)
}

func checkGroupBookmarksSchema(ctx context.Context, db schemaQueryer) error {
	var catalog schemaCatalog
	if json.Unmarshal(contracts.GroupPostBookmarksSchemaCatalog, &catalog) != nil ||
		validateFeatureSchema(ctx, db, catalog, "group-post-bookmarks") != nil {
		return errGroupBookmarksSchema
	}
	return nil
}

func readGroupPostBookmarked(ctx context.Context, db groupDetailQueryer, viewer, post int64) (bool, error) {
	if viewer <= 0 || post <= 0 {
		return false, nil
	}
	var marked int
	err := db.QueryRowContext(ctx, groupBookmarkExistsSQL, sql.Named("user_id", viewer), sql.Named("post_id", post)).Scan(&marked)
	if errors.Is(err, sql.ErrNoRows) {
		return false, nil
	}
	if oracleErrorCode(err, "ORA-00942") && schemaOwnerMatches(ctx, db) {
		var present int
		if errors.Is(db.QueryRowContext(ctx, groupBookmarkTablePresentSQL).Scan(&present), sql.ErrNoRows) {
			return false, nil
		}
	}
	if privateMediaSchemaMissing(err) {
		return false, errGroupBookmarksSchema
	}
	if err != nil {
		return false, errSessionStore
	}
	return true, nil
}

func (s OracleSessions) WriteGroupPostBookmark(ctx context.Context, actor, group, post int64, bookmarked bool) (map[string]any, error) {
	conn, err := s.DB.Conn(ctx)
	if err != nil {
		return nil, errSessionStore
	}
	defer conn.Close()
	if err := checkGroupBookmarksSchema(ctx, conn); err != nil {
		return nil, err
	}
	tx, err := conn.BeginTx(ctx, nil)
	if err != nil {
		return nil, errSessionStore
	}
	defer tx.Rollback()
	gb, ab, pb := sql.Named("group_id", group), sql.Named("user_id", actor), sql.Named("post_id", post)
	if err := lockGroupContent(ctx, tx, ab, gb); err != nil {
		return nil, err
	}
	author, err := requireGroupPostAuthor(ctx, tx, gb, pb)
	if err != nil {
		return nil, err
	}
	if err := requireVisibleGroupAuthor(ctx, tx, actor, author, "群组帖子不存在"); err != nil {
		return nil, err
	}
	if bookmarked {
		if _, err := tx.ExecContext(ctx, insertGroupBookmarkSQL, ab, gb, pb); err != nil {
			return nil, errSessionStore
		}
	} else {
		if _, err := tx.ExecContext(ctx, deleteGroupBookmarkSQL, ab, gb, pb); err != nil {
			return nil, errSessionStore
		}
	}
	if err := requireVisibleGroupAuthor(ctx, tx, actor, author, "群组帖子不存在"); err != nil {
		return nil, err
	}
	if tx.Commit() != nil {
		return nil, errSessionStore
	}
	return map[string]any{"post_id": post, "group_id": group, "is_bookmarked": bookmarked}, nil
}

func (s OracleSessions) ListMyGroupBookmarks(ctx context.Context, viewer int64, page SessionPage, storage StorageURLPolicy) ([]groupPost, int64, error) {
	conn, err := s.DB.Conn(ctx)
	if err != nil {
		return nil, 0, errSessionStore
	}
	defer conn.Close()
	if err := checkGroupBookmarksSchema(ctx, conn); err != nil {
		return nil, 0, err
	}
	rows, err := conn.QueryContext(ctx, myGroupBookmarksSQL,
		sql.Named("viewer_id", viewer), sql.Named("start_row", page.Start), sql.Named("end_row", page.End))
	if err != nil {
		return nil, 0, errSessionStore
	}
	defer rows.Close()
	var total int64
	type bookmarkedRow struct {
		base                 groupPostRow
		groupName, groupSlug sql.NullString
		bookmarkedAt         sql.NullTime
	}
	var scanned []bookmarkedRow
	for rows.Next() {
		var r bookmarkedRow
		err = rows.Scan(&total, &r.base.id, &r.base.group, &r.groupName, &r.groupSlug, &r.bookmarkedAt,
			&r.base.author, &r.base.content, &r.base.media, &r.base.pinned, &r.base.announcement,
			&r.base.likes, &r.base.comments, &r.base.views, &r.base.created, &r.base.updated, &r.base.liked)
		if err != nil {
			return nil, 0, errSessionStore
		}
		if r.base.id.Valid {
			scanned = append(scanned, r)
		}
	}
	if rows.Err() != nil || rows.Close() != nil {
		return nil, 0, errSessionStore
	}
	items := make([]groupPost, 0, len(scanned))
	for _, r := range scanned {
		item, err := hydrateGroupPost(ctx, conn, viewer, r.base, storage)
		if err != nil {
			return nil, 0, err
		}
		if err := hydrateGroupPostExtras(ctx, conn, viewer, &item); err != nil {
			return nil, 0, err
		}
		item.Bookmarked = true
		item.GroupName = r.groupName.String
		item.GroupSlug = r.groupSlug.String
		if date := profileDate(r.bookmarkedAt); date != nil {
			item.BookmarkedAt = *date
		}
		items = append(items, item)
	}
	return items, total, nil
}

func groupPostBookmarkRoute(w http.ResponseWriter, r *http.Request, codec *auth.TokenManager, repo SessionRepository) bool {
	if r.Method != http.MethodPost && r.Method != http.MethodDelete {
		return false
	}
	path, ok := strings.CutPrefix(r.URL.EscapedPath(), "/api/v2/groups/")
	parts := strings.Split(path, "/")
	if !ok || len(parts) != 4 || parts[1] != "posts" || parts[3] != "bookmarks" {
		return false
	}
	w.Header().Set("Cache-Control", "private, no-store")
	actor, group, valid := interactionIdentity(w, r, codec, repo, parts[0])
	if !valid {
		return true
	}
	post, valid := groupContentPostID(parts[2])
	if !valid {
		respond(w, 400, 40001, "post_id 参数错误", nil)
		return true
	}
	store, ok := repo.(groupPostBookmarkStore)
	if !ok {
		respond(w, 500, 50001, "服务器内部错误", nil)
		return true
	}
	result, err := store.WriteGroupPostBookmark(r.Context(), actor, group, post, r.Method == http.MethodPost)
	if errors.Is(err, errGroupBookmarksSchema) {
		respond(w, 503, 50301, "服务暂不可用，请稍后重试。", nil)
		return true
	}
	if err != nil {
		groupInviteReadError(w, err)
		return true
	}
	respond(w, 200, 200, "success", result)
	return true
}

func listMyGroupBookmarks(w http.ResponseWriter, r *http.Request, codec *auth.TokenManager, repo SessionRepository, storage StorageURLPolicy) {
	w.Header().Set("Cache-Control", "private, no-store")
	viewer, ok := interactionActor(w, r, codec, repo)
	if !ok {
		return
	}
	page := sessionPagination(parseSessionQuery(r.URL.RawQuery))
	store, ok := repo.(groupPostBookmarkStore)
	if !ok {
		respond(w, 500, 50001, "服务器内部错误", nil)
		return
	}
	items, total, err := store.ListMyGroupBookmarks(r.Context(), viewer, page, storage)
	switch {
	case errors.Is(err, errGroupBookmarksSchema):
		respond(w, 503, 50301, "服务暂不可用，请稍后重试。", nil)
	case errors.Is(err, errGroupMemberProfileMissing):
		respond(w, 404, 40401, "用户不存在", nil)
	case errors.Is(err, errPostPollUnavailable):
		failure := postPollFailure(err)
		respond(w, failure.status, failure.status*100+1, failure.message, nil)
	case errors.Is(err, errPostMarkdownUnavailable):
		failure := postMarkdownFailure(err)
		respond(w, failure.status, failure.status*100+1, failure.message, nil)
	case err != nil:
		respond(w, 500, 50001, "服务器内部错误", nil)
	default:
		meta := map[string]any{"page": page.Page, "page_size": page.PageSize, "total": total, "has_next": page.End < float64(total)}
		w.Header().Set("Content-Type", "application/json; charset=utf-8")
		_ = json.NewEncoder(w).Encode(map[string]any{"code": 200, "message": "success", "data": items, "meta": meta})
	}
}
