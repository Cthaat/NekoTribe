// 本文件实现帖子编辑历史查询的 HTTP 路由、分页参数解析以及带权限隔离的只读数据库读取。
// 仅帖子作者本人，或当前动态名册中被指派处理该帖待审/标记工单的审核员可读取 90 天留存期内的修订记录，
// 未授权与帖子不存在统一返回 404 以避免暴露私密帖存在性。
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

// postRevision 表示单条已归档的帖子历史版本快照。
type postRevision struct {
	Number     int64   `json:"revision_no"`
	Content    *string `json:"content"`
	Markdown   *string `json:"markdown"`
	ArchivedAt string  `json:"archived_at"`
}

// postRevisionStore 定义编辑历史分页读取仓储接口。
type postRevisionStore interface {
	ReadPostRevisions(context.Context, int64, int64, int64, int64, moderationPolicy) ([]postRevision, error)
}

// parsePostRevisionQuery 严格解析编辑历史查询参数，仅允许单值正整数 limit（默认 20，最大 50）
// 与游标 before_revision_no，出现重复键或未知参数即判非法。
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

// postRevisionsRoute 处理 GET /api/v2/posts/{id}/revisions 请求：
// 完成鉴权与参数校验后拉取 limit+1 条修订用于计算下一页游标，并统一以 bookmarkJSONWriter 输出响应。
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
	// 仓储查询最多返回 limit+1 条，若超出 limit 则截断并以当前页最后一条修订号作为下一页游标。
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

// 编辑历史时间基准、90 天保留期及只读查询 SQL 常量。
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

// ReadPostRevisions 在只读事务内校验帖子可见性与读取授权后分页返回未过期的历史版本（最多 limit+1 条）。
// 非作者访问时同时要求：1) 处于实时审核员名册；2) 拥有该帖指派给自己的 pending/flagged 审核工单；
// 3) 查询完成后动态名册未发生变化，防止审核权限在读取窗口被撤销后泄露历史内容。
func (s OracleSessions) ReadPostRevisions(ctx context.Context, actor, post, limit, before int64, policy moderationPolicy) ([]postRevision, error) {
	tx, err := s.DB.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return nil, errPostRevisionsUnavailable
	}
	defer tx.Rollback()
	var author int64
	var snapshot string
	id, user := sql.Named("post_id", post), sql.Named("user_id", actor)
	// 先在只读事务中验证帖子可见并固定单一数据库 UTC 快照时间，用于过滤 90 天过期边界。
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
		// 非作者需通过动态审核员名册校验，且当前被指派处理该帖活跃审核工单。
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
	// 读取结束前二次核验动态审核员名册快照是否被轮换，防止权限撤销竞态。
	if author != actor && !maps.Equal(live.Accounts, currentPostRevisionReviewers(cfg.reviewersPath, policy).Accounts) {
		return nil, errPostReferenceUnavailable
	}
	return items, nil
}
