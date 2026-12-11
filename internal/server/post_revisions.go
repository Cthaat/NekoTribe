package server

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"maps"
	"net/http"
	"net/url"
	"strings"

	"github.com/Cthaat/NekoTribe/backend-go/internal/auth"
)

type postRevision struct {
	Number     int64   `json:"revision_no"`
	Content    *string `json:"content"`
	Markdown   *string `json:"markdown"`
	ArchivedAt string  `json:"archived_at"`
}

type postRevisionStore interface {
	ReadPostRevisions(context.Context, int64, int64, int64, int64, moderationPolicy) ([]postRevision, error)
}

func parsePostRevisionQuery(raw string) (limit, before int64, ok bool) {
	limit = 20
	valuesByKey, err := url.ParseQuery(raw)
	if err != nil {
		return 0, 0, false
	}
	for key, values := range valuesByKey {
		if len(values) != 1 {
			return 0, 0, false
		}
		id, valid := bookmarkID(values[0])
		if !valid {
			return 0, 0, false
		}
		switch key {
		case "limit":
			if id > 50 {
				return 0, 0, false
			}
			limit = id
		case "before_revision_no":
			before = id
		default:
			return 0, 0, false
		}
	}
	return limit, before, true
}

func postRevisionsRoute(w http.ResponseWriter, r *http.Request, codec *auth.TokenManager, repo SessionRepository, cfg RefreshConfig) bool {
	path := r.URL.EscapedPath()
	post, ok := strings.CutPrefix(path, "/api/v2/posts/")
	id, okID := strings.CutSuffix(post, "/revisions")
	if r.Method != http.MethodGet || !ok || !okID || id == "" || strings.Contains(id, "/") {
		return false
	}
	w = bookmarkJSONWriter{w, path}
	owner, postID, ok := interactionIdentity(w, r, codec, repo, id)
	if !ok {
		return true
	}
	limit, before, valid := parsePostRevisionQuery(r.URL.RawQuery)
	if !valid {
		respond(w, 400, 40001, "编辑历史查询参数错误", nil)
		return true
	}
	store, ok := repo.(postRevisionStore)
	if !ok {
		respond(w, 503, 50301, "编辑历史暂不可用", nil)
		return true
	}
	policy := conversationPolicy("", cfg.ModerationAdminAccounts)
	items, err := store.ReadPostRevisions(r.Context(), owner, postID, limit, before, policy)
	if err != nil {
		switch {
		case errors.Is(err, errPostReferenceUnavailable):
			respond(w, 404, 40401, "帖子不存在", nil)
		case errors.Is(err, errPostRevisionsUnavailable):
			respond(w, 503, 50301, "编辑历史暂不可用", nil)
		default:
			respond(w, 500, 50001, "服务器内部错误", nil)
		}
		return true
	}
	var next *int64
	if int64(len(items)) > limit {
		items = items[:limit]
		next = &items[len(items)-1].Number
	}
	if items == nil {
		items = []postRevision{}
	}
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	_ = json.NewEncoder(w).Encode(struct {
		Code    int            `json:"code"`
		Message string         `json:"message"`
		Data    []postRevision `json:"data"`
		Meta    map[string]any `json:"meta"`
	}{200, "success", items, map[string]any{"has_next": next != nil, "next_before_revision_no": next}})
	return true
}

const revisionUTC = "SYS_EXTRACT_UTC(SYSTIMESTAMP)"
const revisionExpired = "INTERVAL '90' DAY"
const revisionUTCFormat = "YYYYMMDDHH24MISSFF6"

const postRevisionReaderSQL = `SELECT v.author_id,TO_CHAR(` + revisionUTC + `,'` + revisionUTCFormat + `')
FROM v_post_feed_item v WHERE v.post_id=:post_id AND v.post_type='post' AND fn_can_view_post(:user_id,v.post_id)=1`
const postRevisionScopeSQL = `SELECT 1 FROM n_moderation_cases
WHERE target_type='post' AND target_id=:post_id AND assigned_to=:user_id
AND status IN ('pending','flagged')`
const readPostRevisionsSQL = `SELECT revision_no,content,markdown,
TO_CHAR(archived_at,'YYYY-MM-DD"T"HH24:MI:SS.FF6"Z"')
FROM n_post_revisions WHERE post_id=:post_id AND (:before_no=0 OR revision_no<:before_no)
AND archived_at>TO_TIMESTAMP(:snapshot_utc,'` + revisionUTCFormat + `')-` + revisionExpired + `
ORDER BY revision_no DESC FETCH FIRST :sample_count ROWS ONLY`

func (s OracleSessions) ReadPostRevisions(ctx context.Context, actor, post, limit, before int64, policy moderationPolicy) ([]postRevision, error) {
	tx, err := s.DB.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return nil, errPostRevisionsUnavailable
	}
	defer tx.Rollback()
	var author int64
	var snapshot string
	id, user := sql.Named("post_id", post), sql.Named("user_id", actor)
	err = tx.QueryRowContext(ctx, postRevisionReaderSQL, id, user).Scan(&author, &snapshot)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, errPostReferenceUnavailable
	}
	if err != nil {
		return nil, errSessionStore
	}
	cfg, _ := ctx.Value(postRevisionsContext{}).(postRevisionsConfig)
	var live moderationPolicy
	if author != actor {
		live = currentPostRevisionReviewers(cfg.reviewersPath, policy)
		eligible, err := checkModerationAccess(ctx, tx, actor, live)
		if err != nil {
			return nil, err
		}
		if !eligible {
			return nil, errPostReferenceUnavailable
		}
		var found int
		err = tx.QueryRowContext(ctx, postRevisionScopeSQL, id, user).Scan(&found)
		if errors.Is(err, sql.ErrNoRows) || privateMediaSchemaMissing(err) {
			return nil, errPostReferenceUnavailable
		}
		if err != nil {
			return nil, errSessionStore
		}
	}
	if err := readyPostRevisions(ctx, tx, cfg); err != nil {
		return nil, err
	}
	rows, err := tx.QueryContext(ctx, readPostRevisionsSQL, id, sql.Named("before_no", before),
		sql.Named("snapshot_utc", snapshot), sql.Named("sample_count", limit+1))
	if err != nil {
		return nil, errPostRevisionsUnavailable
	}
	defer rows.Close()
	items := make([]postRevision, 0, limit+1)
	for rows.Next() {
		var r postRevision
		var body, markdown sql.NullString
		if err := rows.Scan(&r.Number, &body, &markdown, &r.ArchivedAt); err != nil {
			return nil, errSessionStore
		}
		r.Content, r.Markdown = nullableString(body), nullableString(markdown)
		items = append(items, r)
	}
	if rows.Err() != nil {
		return nil, errSessionStore
	}
	if author != actor && !maps.Equal(live.Accounts, currentPostRevisionReviewers(cfg.reviewersPath, policy).Accounts) {
		return nil, errPostReferenceUnavailable
	}
	return items, nil
}
