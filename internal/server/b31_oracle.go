package server

import (
	"context"
	"database/sql"
	"encoding/base64"
	"encoding/json"
	"errors"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/Cthaat/NekoTribe/backend-go/contracts"
	"github.com/Cthaat/NekoTribe/backend-go/internal/auth"
)

type b31OracleProvider interface {
	b31OracleDB() *sql.DB
}

func (s OracleSessions) b31OracleDB() *sql.DB {
	return s.DB
}

func b31OpenOracleConn(ctx context.Context, repository SessionRepository) (*sql.Conn, bool) {
	provider, ok := repository.(b31OracleProvider)
	if !ok {
		return nil, false
	}
	db := provider.b31OracleDB()
	if db == nil {
		return nil, false
	}
	conn, err := db.Conn(ctx)
	if err != nil {
		return nil, false
	}
	var catalog schemaCatalog
	if json.Unmarshal(contracts.B31PersistenceSchemaCatalog, &catalog) != nil ||
		validateFeatureSchema(ctx, conn, catalog, "b31-persistence") != nil {
		_ = conn.Close()
		return nil, false
	}
	return conn, true
}

func b31OracleRoute(w http.ResponseWriter, r *http.Request, codec *auth.TokenManager, repository SessionRepository) bool {
	if !b31Enabled() {
		return false
	}
	p := r.URL.EscapedPath()
	isB31Path := p == "/api/v2/push/subscriptions" ||
		strings.HasPrefix(p, "/api/v2/push/subscriptions/") ||
		p == "/api/v2/notifications/preferences" ||
		p == "/api/v2/posts/threads" ||
		(strings.HasPrefix(p, "/api/v2/posts/") && strings.HasSuffix(p, "/thread")) ||
		p == "/api/v2/lists" ||
		strings.HasPrefix(p, "/api/v2/lists/") ||
		p == "/api/v2/account/exports" ||
		strings.HasPrefix(p, "/api/v2/account/exports/")
	if !isB31Path {
		return false
	}
	conn, ok := b31OpenOracleConn(r.Context(), repository)
	if !ok {
		// A configured Oracle repository must never silently switch to process-local state.
		if _, configured := repository.(b31OracleProvider); configured {
			w.Header().Set("Cache-Control", "private, no-store")
			respond(w, 503, 50301, "服务暂不可用", nil)
			return true
		}
		return false
	}
	defer conn.Close()
	w.Header().Set("Cache-Control", "private, no-store")

	switch {
	case p == "/api/v2/push/subscriptions" && r.Method == http.MethodGet:
		return b31OracleListPushSubs(w, r, codec, repository, conn)
	case p == "/api/v2/push/subscriptions" && r.Method == http.MethodPost:
		return b31OracleUpsertPushSub(w, r, codec, repository, conn)
	case strings.HasPrefix(p, "/api/v2/push/subscriptions/") && r.Method == http.MethodDelete:
		return b31OracleDeletePushSub(w, r, codec, repository, conn, strings.TrimPrefix(p, "/api/v2/push/subscriptions/"))
	case p == "/api/v2/notifications/preferences" && r.Method == http.MethodGet:
		return b31OracleGetNotifPrefs(w, r, codec, repository, conn)
	case p == "/api/v2/notifications/preferences" && r.Method == http.MethodPatch:
		return b31OraclePatchNotifPrefs(w, r, codec, repository, conn)
	case p == "/api/v2/posts/threads" && r.Method == http.MethodPost:
		return b31OracleCreateThread(w, r, codec, repository, conn)
	case strings.HasPrefix(p, "/api/v2/posts/") && strings.HasSuffix(p, "/thread") && r.Method == http.MethodGet:
		return b31OracleGetThread(w, r, codec, repository, conn, strings.TrimSuffix(strings.TrimPrefix(p, "/api/v2/posts/"), "/thread"))
	case p == "/api/v2/lists" && r.Method == http.MethodGet:
		return b31OracleOwnedLists(w, r, codec, repository, conn)
	case p == "/api/v2/lists" && r.Method == http.MethodPost:
		return b31OracleCreateList(w, r, codec, repository, conn)
	case strings.HasPrefix(p, "/api/v2/lists/"):
		return b31OracleListItemRoute(w, r, codec, repository, conn, p)
	case p == "/api/v2/account/exports" && r.Method == http.MethodPost:
		return b31OracleCreateExport(w, r, codec, repository, conn)
	case strings.HasPrefix(p, "/api/v2/account/exports/") && strings.HasSuffix(p, "/download") && r.Method == http.MethodGet:
		id := strings.TrimSuffix(strings.TrimPrefix(p, "/api/v2/account/exports/"), "/download")
		return b31OracleDownloadExport(w, r, codec, repository, conn, id)
	case strings.HasPrefix(p, "/api/v2/account/exports/") && r.Method == http.MethodGet:
		id := strings.TrimPrefix(p, "/api/v2/account/exports/")
		return b31OracleGetExport(w, r, codec, repository, conn, id)
	}
	return false
}

const b31TimelineSQL = `WITH candidates AS (
  SELECT p.post_id, p.author_id, p.thread_id, p.thread_position, p.visibility,
         p.created_at, 'thread' AS post_source, '1' AS source_rank
  FROM n_post_threads p
  JOIN n_user_list_members m ON m.member_user_id = p.author_id AND m.list_id = :list_id
  WHERE p.is_deleted = 0 AND (p.visibility = 'public' OR p.author_id = :viewer_id OR
        (p.visibility = 'followers' AND EXISTS (
          SELECT 1 FROM n_user_follows f WHERE f.follower_id = :viewer_id
            AND f.following_id = p.author_id AND f.status = 'active'
        )))
  UNION ALL
  SELECT np.post_id, np.author_id, np.post_id, 1, np.visibility,
         np.created_at, 'post', '0'
  FROM n_posts np
  JOIN n_user_list_members m ON m.member_user_id = np.author_id AND m.list_id = :list_id
  WHERE np.is_deleted = 0 AND fn_can_view_post(:viewer_id, np.post_id) = 1
    AND (np.visibility IN ('public','private','followers')
         OR (:paged = 1 AND np.visibility = 'mentioned'))
), eligible_entries AS (
  SELECT c.*, TO_CHAR(CAST(c.created_at AS TIMESTAMP(9)), 'YYYYMMDDHH24MISSFF9')
         || c.source_rank || TO_CHAR(c.post_id, 'FM0000000000000000000') AS sort_key
  FROM candidates c
  JOIN n_users u ON u.user_id = c.author_id
  JOIN n_user_lists l ON l.list_id = :list_id
  WHERE (l.visibility = 'public' OR l.owner_id = :viewer_id)
    AND u.is_active = 1 AND u.status = 'active'
    AND NOT EXISTS (
      SELECT 1 FROM n_user_blocks b
      WHERE (b.user_id = :viewer_id AND b.target_user_id = u.user_id)
         OR (b.user_id = u.user_id AND b.target_user_id = :viewer_id)
    )
), page_rows AS (
  SELECT * FROM eligible_entries WHERE sort_key < :before_key
  ORDER BY sort_key DESC FETCH FIRST 51 ROWS ONLY
)
SELECT x.post_id, x.author_id, x.thread_id, x.thread_position,
       NVL(t.content, n.content) AS content, x.visibility, x.created_at, x.post_source, x.sort_key
FROM page_rows x
LEFT JOIN n_post_threads t ON x.post_source = 'thread' AND t.post_id = x.post_id
LEFT JOIN n_posts n ON x.post_source = 'post' AND n.post_id = x.post_id
ORDER BY x.sort_key DESC`

const b31VisibleThreadSQL = `SELECT p.post_id, p.author_id, p.thread_id, p.thread_position, p.content,
       p.visibility, p.created_at
FROM n_post_threads a
JOIN n_post_threads p ON p.thread_id = a.thread_id AND p.author_id = a.author_id
JOIN n_users u ON u.user_id = p.author_id
WHERE a.post_id = :post_id AND a.is_deleted = 0 AND p.is_deleted = 0
    AND u.is_active = 1 AND u.status = 'active'
    AND NOT EXISTS (
      SELECT 1 FROM n_user_blocks b
      WHERE (b.user_id = :viewer_id AND b.target_user_id = u.user_id)
         OR (b.user_id = u.user_id AND b.target_user_id = :viewer_id)
    )
    AND (p.visibility = 'public' OR p.author_id = :viewer_id OR
        (p.visibility = 'followers' AND EXISTS (
          SELECT 1 FROM n_user_follows f WHERE f.follower_id = :viewer_id
            AND f.following_id = p.author_id AND f.status = 'active'
        )))
ORDER BY p.thread_position ASC`

var b31TimelineKey = regexp.MustCompile(`^[0-9]{23}[01][0-9]{19}$`)

func b31TimelineParams(raw string, listID int64) (string, int, bool) {
	q, err := url.ParseQuery(raw)
	if err != nil || len(q["pageMode"]) > 1 || len(q["cursor"]) > 1 {
		return "", 0, false
	}
	paged := 0
	if q.Has("pageMode") {
		if q.Get("pageMode") != "cursor" {
			return "", 0, false
		}
		paged = 1
	}
	if !q.Has("cursor") {
		return strings.Repeat("9", 43), paged, true
	}
	key, ok := strings.CutPrefix(q.Get("cursor"), "v1."+strconv.FormatInt(listID, 10)+".")
	return key, paged, ok && paged == 1 && b31TimelineKey.MatchString(key)
}

type b31TimelinePost struct {
	b31ThreadPost
	Source string `json:"source"`
}

type b31TimelinePage struct {
	Items      []b31TimelinePost `json:"items"`
	NextCursor *string           `json:"nextCursor"`
}

func b31TimelineResult(listID int64, posts []b31TimelinePost, lastKey string) b31TimelinePage {
	if len(posts) <= 50 {
		return b31TimelinePage{Items: posts}
	}
	next := "v1." + strconv.FormatInt(listID, 10) + "." + lastKey
	return b31TimelinePage{Items: posts[:50], NextCursor: &next}
}

func b31OracleScanList(row interface{ Scan(...any) error }) (b31UserList, error) {
	var item b31UserList
	var desc sql.NullString
	var createdAt, updatedAt sql.NullTime
	if err := row.Scan(&item.ID, &item.OwnerID, &item.Name, &desc, &item.Visibility, &createdAt, &updatedAt, &item.MemberCount); err != nil {
		return item, err
	}
	if desc.Valid {
		item.Description = desc.String
	}
	if ts := profileDate(createdAt); ts != nil {
		item.CreatedAt = *ts
	}
	if ts := profileDate(updatedAt); ts != nil {
		item.UpdatedAt = *ts
	}
	return item, nil
}

const b31OracleSelectListSQL = `SELECT l.list_id, l.owner_id, l.name, l.description, l.visibility, l.created_at, l.updated_at,
  (SELECT COUNT(*) FROM n_user_list_members m WHERE m.list_id = l.list_id) AS member_count
  FROM n_user_lists l`

func b31OracleOwnedLists(w http.ResponseWriter, r *http.Request, codec *auth.TokenManager, repository SessionRepository, conn *sql.Conn) bool {
	user, ok := interactionActor(w, r, codec, repository)
	if !ok {
		return true
	}
	rows, err := conn.QueryContext(r.Context(), b31OracleSelectListSQL+` WHERE l.owner_id = :owner_id ORDER BY l.list_id ASC`, sql.Named("owner_id", user))
	if err != nil {
		respond(w, 500, 50001, "服务器内部错误", nil)
		return true
	}
	defer rows.Close()
	out := make([]b31UserList, 0)
	for rows.Next() {
		item, scanErr := b31OracleScanList(rows)
		if scanErr != nil {
			respond(w, 500, 50001, "服务器内部错误", nil)
			return true
		}
		out = append(out, item)
	}
	respond(w, 200, 200, "success", out)
	return true
}

func b31OracleCreateList(w http.ResponseWriter, r *http.Request, codec *auth.TokenManager, repository SessionRepository, conn *sql.Conn) bool {
	user, ok := interactionActor(w, r, codec, repository)
	if !ok {
		return true
	}
	body, ok := readLoginBody(r)
	if !ok {
		respond(w, 422, 42201, "请求体必须是 JSON 对象", nil)
		return true
	}
	name, _ := body["name"].(string)
	name = strings.TrimSpace(name)
	if utf8.RuneCountInString(name) < 1 || utf8.RuneCountInString(name) > 64 {
		respond(w, 422, 42201, "列表名称长度须为 1-64 字符", nil)
		return true
	}
	desc, _ := body["description"].(string)
	desc = strings.TrimSpace(desc)
	if utf8.RuneCountInString(desc) > 256 {
		respond(w, 422, 42201, "列表简介最多 256 字符", nil)
		return true
	}
	vis := "private"
	if rawVis, exists := body["visibility"]; exists {
		v, _ := rawVis.(string)
		if v != "public" && v != "private" {
			respond(w, 422, 42201, "visibility 仅支持 public 或 private", nil)
			return true
		}
		vis = v
	}

	tx, err := conn.BeginTx(r.Context(), nil)
	if err != nil {
		respond(w, 500, 50001, "服务器内部错误", nil)
		return true
	}
	defer tx.Rollback()

	var count int
	if err := tx.QueryRowContext(r.Context(), `SELECT COUNT(*) FROM n_user_lists WHERE owner_id = :owner_id`, sql.Named("owner_id", user)).Scan(&count); err != nil {
		respond(w, 500, 50001, "服务器内部错误", nil)
		return true
	}
	if count >= b31MaxListsPerUser {
		respond(w, 422, 42201, "单个用户最多创建 20 个列表", nil)
		return true
	}
	var listID int64
	if err := tx.QueryRowContext(r.Context(), `SELECT seq_user_lists.NEXTVAL FROM dual`).Scan(&listID); err != nil {
		respond(w, 500, 50001, "服务器内部错误", nil)
		return true
	}
	var descParam any
	if desc != "" {
		descParam = desc
	}
	if _, err := tx.ExecContext(r.Context(),
		`INSERT INTO n_user_lists (list_id, owner_id, name, description, visibility) VALUES (:list_id, :owner_id, :name, :description, :visibility)`,
		sql.Named("list_id", listID), sql.Named("owner_id", user), sql.Named("name", name), sql.Named("description", descParam), sql.Named("visibility", vis),
	); err != nil {
		respond(w, 500, 50001, "服务器内部错误", nil)
		return true
	}
	created, err := b31OracleScanList(tx.QueryRowContext(r.Context(), b31OracleSelectListSQL+` WHERE l.list_id = :list_id`, sql.Named("list_id", listID)))
	if err != nil || tx.Commit() != nil {
		respond(w, 500, 50001, "服务器内部错误", nil)
		return true
	}
	respond(w, 200, 200, "success", created)
	return true
}

func b31OracleListItemRoute(w http.ResponseWriter, r *http.Request, codec *auth.TokenManager, repository SessionRepository, conn *sql.Conn, p string) bool {
	rest := strings.TrimPrefix(p, "/api/v2/lists/")
	parts := strings.Split(rest, "/")
	listID, ok := b31ParsePositiveID(parts[0])
	if !ok {
		return false
	}
	user, ok := interactionActor(w, r, codec, repository)
	if !ok {
		return true
	}

	switch {
	case len(parts) == 1 && r.Method == http.MethodGet:
		item, err := b31OracleScanList(conn.QueryRowContext(r.Context(), b31OracleSelectListSQL+` WHERE l.list_id = :list_id`, sql.Named("list_id", listID)))
		if errors.Is(err, sql.ErrNoRows) || (err == nil && item.Visibility == "private" && item.OwnerID != user) {
			respond(w, 404, 40401, "列表不存在", nil)
			return true
		}
		if err != nil {
			respond(w, 500, 50001, "服务器内部错误", nil)
			return true
		}
		respond(w, 200, 200, "success", item)
		return true

	case len(parts) == 1 && r.Method == http.MethodPatch:
		body, bodyOk := readLoginBody(r)
		if !bodyOk {
			respond(w, 422, 42201, "请求体必须是 JSON 对象", nil)
			return true
		}
		clauses := make([]string, 0, 3)
		args := []any{sql.Named("list_id", listID), sql.Named("owner_id", user)}
		if rawName, exists := body["name"]; exists {
			s, isStr := rawName.(string)
			s = strings.TrimSpace(s)
			if !isStr || utf8.RuneCountInString(s) < 1 || utf8.RuneCountInString(s) > 64 {
				respond(w, 422, 42201, "列表名称长度须为 1-64 字符", nil)
				return true
			}
			clauses = append(clauses, "name = :name")
			args = append(args, sql.Named("name", s))
		}
		if rawDesc, exists := body["description"]; exists {
			var descParam any
			if rawDesc != nil {
				s, isStr := rawDesc.(string)
				if !isStr || utf8.RuneCountInString(strings.TrimSpace(s)) > 256 {
					respond(w, 422, 42201, "列表简介最多 256 字符", nil)
					return true
				}
				if trimmed := strings.TrimSpace(s); trimmed != "" {
					descParam = trimmed
				}
			}
			clauses = append(clauses, "description = :description")
			args = append(args, sql.Named("description", descParam))
		}
		if rawVis, exists := body["visibility"]; exists {
			v, _ := rawVis.(string)
			if v != "public" && v != "private" {
				respond(w, 422, 42201, "visibility 仅支持 public 或 private", nil)
				return true
			}
			clauses = append(clauses, "visibility = :visibility")
			args = append(args, sql.Named("visibility", v))
		}
		tx, err := conn.BeginTx(r.Context(), nil)
		if err != nil {
			respond(w, 500, 50001, "服务器内部错误", nil)
			return true
		}
		defer tx.Rollback()
		existing, err := b31OracleScanList(tx.QueryRowContext(r.Context(), b31OracleSelectListSQL+` WHERE l.list_id = :list_id`, sql.Named("list_id", listID)))
		if errors.Is(err, sql.ErrNoRows) || (err == nil && existing.OwnerID != user) {
			respond(w, 404, 40401, "列表不存在", nil)
			return true
		}
		if err != nil {
			respond(w, 500, 50001, "服务器内部错误", nil)
			return true
		}
		if len(clauses) > 0 {
			if _, err := tx.ExecContext(r.Context(), "UPDATE n_user_lists SET "+strings.Join(clauses, ", ")+", updated_at = CURRENT_TIMESTAMP WHERE list_id = :list_id AND owner_id = :owner_id", args...); err != nil {
				respond(w, 500, 50001, "服务器内部错误", nil)
				return true
			}
		}
		updated, err := b31OracleScanList(tx.QueryRowContext(r.Context(), b31OracleSelectListSQL+` WHERE l.list_id = :list_id`, sql.Named("list_id", listID)))
		if err != nil || tx.Commit() != nil {
			respond(w, 500, 50001, "服务器内部错误", nil)
			return true
		}
		respond(w, 200, 200, "success", updated)
		return true

	case len(parts) == 1 && r.Method == http.MethodDelete:
		tx, err := conn.BeginTx(r.Context(), nil)
		if err != nil {
			respond(w, 500, 50001, "服务器内部错误", nil)
			return true
		}
		defer tx.Rollback()
		existing, err := b31OracleScanList(tx.QueryRowContext(r.Context(), b31OracleSelectListSQL+` WHERE l.list_id = :list_id`, sql.Named("list_id", listID)))
		if errors.Is(err, sql.ErrNoRows) || (err == nil && existing.OwnerID != user) {
			respond(w, 404, 40401, "列表不存在", nil)
			return true
		}
		if err != nil {
			respond(w, 500, 50001, "服务器内部错误", nil)
			return true
		}
		if _, err := tx.ExecContext(r.Context(), `DELETE FROM n_user_lists WHERE list_id = :list_id AND owner_id = :owner_id`, sql.Named("list_id", listID), sql.Named("owner_id", user)); err != nil || tx.Commit() != nil {
			respond(w, 500, 50001, "服务器内部错误", nil)
			return true
		}
		respond(w, 200, 200, "success", map[string]any{"deleted": true, "id": listID})
		return true

	case len(parts) == 3 && parts[1] == "members":
		targetID, idOk := b31ParsePositiveID(parts[2])
		if !idOk {
			return false
		}
		tx, err := conn.BeginTx(r.Context(), nil)
		if err != nil {
			respond(w, 500, 50001, "服务器内部错误", nil)
			return true
		}
		defer tx.Rollback()
		var ownerID int64
		err = tx.QueryRowContext(r.Context(), `SELECT owner_id FROM n_user_lists WHERE list_id = :list_id FOR UPDATE`, sql.Named("list_id", listID)).Scan(&ownerID)
		if errors.Is(err, sql.ErrNoRows) || (err == nil && ownerID != user) {
			respond(w, 404, 40401, "列表不存在", nil)
			return true
		}
		if err != nil {
			respond(w, 500, 50001, "服务器内部错误", nil)
			return true
		}
		if r.Method == http.MethodPost {
			var allowed int64
			err := tx.QueryRowContext(r.Context(), `SELECT user_id FROM n_users WHERE user_id = :member_user_id AND is_active = 1 AND status = 'active'
				AND NOT EXISTS (SELECT 1 FROM n_user_blocks b
					WHERE (b.user_id = :actor AND b.target_user_id = :member_user_id)
					   OR (b.user_id = :member_user_id AND b.target_user_id = :actor))`,
				sql.Named("member_user_id", targetID), sql.Named("actor", user)).Scan(&allowed)
			if errors.Is(err, sql.ErrNoRows) {
				respond(w, 422, 42201, "无法加入该成员", nil)
				return true
			}
			if err != nil {
				respond(w, 503, 50301, "持久化服务暂不可用", nil)
				return true
			}
			var present int
			err = tx.QueryRowContext(r.Context(), `SELECT 1 FROM n_user_list_members WHERE list_id = :list_id AND member_user_id = :member_user_id`, sql.Named("list_id", listID), sql.Named("member_user_id", targetID)).Scan(&present)
			if err != nil && !errors.Is(err, sql.ErrNoRows) {
				respond(w, 503, 50301, "持久化服务暂不可用", nil)
				return true
			}
			if errors.Is(err, sql.ErrNoRows) {
				var cnt int
				if err := tx.QueryRowContext(r.Context(), `SELECT COUNT(*) FROM n_user_list_members WHERE list_id = :list_id`, sql.Named("list_id", listID)).Scan(&cnt); err != nil {
					respond(w, 500, 50001, "服务器内部错误", nil)
					return true
				}
				if cnt >= b31MaxMembersPerList {
					respond(w, 422, 42201, "单个列表最多包含 200 名成员", nil)
					return true
				}
				if _, err := tx.ExecContext(r.Context(), `INSERT INTO n_user_list_members (list_id, member_user_id) VALUES (:list_id, :member_user_id)`, sql.Named("list_id", listID), sql.Named("member_user_id", targetID)); err != nil {
					respond(w, 500, 50001, "服务器内部错误", nil)
					return true
				}
			}
		} else if r.Method == http.MethodDelete {
			if _, err := tx.ExecContext(r.Context(), `DELETE FROM n_user_list_members WHERE list_id = :list_id AND member_user_id = :member_user_id`, sql.Named("list_id", listID), sql.Named("member_user_id", targetID)); err != nil {
				respond(w, 500, 50001, "服务器内部错误", nil)
				return true
			}
		} else {
			return false
		}
		updated, err := b31OracleScanList(tx.QueryRowContext(r.Context(), b31OracleSelectListSQL+` WHERE l.list_id = :list_id`, sql.Named("list_id", listID)))
		if err != nil || tx.Commit() != nil {
			respond(w, 500, 50001, "服务器内部错误", nil)
			return true
		}
		respond(w, 200, 200, "success", updated)
		return true

	case len(parts) == 2 && parts[1] == "timeline" && r.Method == http.MethodGet:
		existing, err := b31OracleScanList(conn.QueryRowContext(r.Context(), b31OracleSelectListSQL+` WHERE l.list_id = :list_id`, sql.Named("list_id", listID)))
		if errors.Is(err, sql.ErrNoRows) || (err == nil && existing.Visibility == "private" && existing.OwnerID != user) {
			respond(w, 404, 40401, "列表不存在", nil)
			return true
		}
		if err != nil {
			respond(w, 500, 50001, "服务器内部错误", nil)
			return true
		}
		before, paged, valid := b31TimelineParams(r.URL.RawQuery, listID)
		if !valid {
			respond(w, 422, 42201, "无效的列表分页参数", nil)
			return true
		}
		rows, err := conn.QueryContext(r.Context(), b31TimelineSQL,
			sql.Named("list_id", listID), sql.Named("viewer_id", user),
			sql.Named("paged", paged), sql.Named("before_key", before))
		if err != nil {
			respond(w, 503, 50301, "持久化服务暂不可用", nil)
			return true
		}
		defer rows.Close()
		out := make([]b31TimelinePost, 0, 51)
		var lastKey string
		for rows.Next() {
			var post b31TimelinePost
			var createdAt sql.NullTime
			var key string
			var content sql.NullString
			if err := rows.Scan(&post.ID, &post.AuthorID, &post.ThreadID, &post.ThreadPosition, &content, &post.Visibility, &createdAt, &post.Source, &key); err != nil ||
				!b31TimelineKey.MatchString(key) || (post.Source != "post" && post.Source != "thread") {
				respond(w, 503, 50301, "持久化服务暂不可用", nil)
				return true
			}
			post.Content = content.String
			if ts := profileDate(createdAt); ts != nil {
				post.CreatedAt = *ts
			}
			out = append(out, post)
			if len(out) == 50 {
				lastKey = key
			}
		}
		if rows.Err() != nil {
			respond(w, 503, 50301, "持久化服务暂不可用", nil)
			return true
		}
		page := b31TimelineResult(listID, out, lastKey)
		w.Header().Set("Cache-Control", "private, no-store")
		if paged == 1 {
			respond(w, 200, 200, "success", page)
		} else {
			respond(w, 200, 200, "success", page.Items)
		}
		return true
	}
	return false
}

func b31OracleCreateThread(w http.ResponseWriter, r *http.Request, codec *auth.TokenManager, repository SessionRepository, conn *sql.Conn) bool {
	user, ok := interactionActor(w, r, codec, repository)
	if !ok {
		return true
	}
	body, ok := readLoginBody(r)
	if !ok {
		respond(w, 422, 42201, "请求体必须是 JSON 对象", nil)
		return true
	}
	rawItems, ok := body["items"].([]any)
	if !ok || len(rawItems) < 1 || len(rawItems) > b31MaxThreadPosts {
		respond(w, 422, 42201, "帖子串联长度须为 1-25 条", nil)
		return true
	}
	vis, _ := body["visibility"].(string)
	if vis != "followers" && vis != "private" {
		vis = "public"
	}
	contents := make([]string, 0, len(rawItems))
	for _, item := range rawItems {
		var text string
		switch v := item.(type) {
		case string:
			text = v
		case map[string]any:
			text, _ = v["content"].(string)
		}
		if strings.TrimSpace(text) == "" || utf8.RuneCountInString(text) > 2000 {
			respond(w, 422, 42201, "串联条目内容为空或超限", nil)
			return true
		}
		contents = append(contents, text)
	}
	tx, err := conn.BeginTx(r.Context(), nil)
	if err != nil {
		respond(w, 500, 50001, "服务器内部错误", nil)
		return true
	}
	defer tx.Rollback()
	var threadID int64
	if err := tx.QueryRowContext(r.Context(), `SELECT seq_post_threads_group.NEXTVAL FROM dual`).Scan(&threadID); err != nil {
		respond(w, 500, 50001, "服务器内部错误", nil)
		return true
	}
	for i, text := range contents {
		var postID int64
		if err := tx.QueryRowContext(r.Context(), `SELECT seq_post_threads_post.NEXTVAL FROM dual`).Scan(&postID); err != nil {
			respond(w, 500, 50001, "服务器内部错误", nil)
			return true
		}
		if _, err := tx.ExecContext(r.Context(),
			`INSERT INTO n_post_threads (post_id, thread_id, thread_position, author_id, content, visibility, is_deleted)
			 VALUES (:post_id, :thread_id, :thread_position, :author_id, :content, :visibility, 0)`,
			sql.Named("post_id", postID), sql.Named("thread_id", threadID), sql.Named("thread_position", i+1),
			sql.Named("author_id", user), sql.Named("content", text), sql.Named("visibility", vis),
		); err != nil {
			respond(w, 500, 50001, "服务器内部错误", nil)
			return true
		}
	}
	rows, err := tx.QueryContext(r.Context(),
		`SELECT post_id, author_id, thread_id, thread_position, content, visibility, created_at
		 FROM n_post_threads WHERE thread_id = :thread_id AND is_deleted = 0 ORDER BY thread_position ASC`,
		sql.Named("thread_id", threadID),
	)
	if err != nil {
		respond(w, 500, 50001, "服务器内部错误", nil)
		return true
	}
	created := make([]b31ThreadPost, 0, len(contents))
	for rows.Next() {
		var post b31ThreadPost
		var createdAt sql.NullTime
		if err := rows.Scan(&post.ID, &post.AuthorID, &post.ThreadID, &post.ThreadPosition, &post.Content, &post.Visibility, &createdAt); err != nil {
			rows.Close()
			respond(w, 500, 50001, "服务器内部错误", nil)
			return true
		}
		if ts := profileDate(createdAt); ts != nil {
			post.CreatedAt = *ts
		}
		created = append(created, post)
	}
	rows.Close()
	if tx.Commit() != nil {
		respond(w, 500, 50001, "服务器内部错误", nil)
		return true
	}
	respond(w, 200, 200, "success", map[string]any{"threadId": threadID, "posts": created})
	return true
}

func b31OracleGetThread(w http.ResponseWriter, r *http.Request, codec *auth.TokenManager, repository SessionRepository, conn *sql.Conn, idStr string) bool {
	postID, ok := b31ParsePositiveID(idStr)
	if !ok {
		return false
	}
	viewer, ok := interactionActor(w, r, codec, repository)
	if !ok {
		return true
	}
	rows, err := conn.QueryContext(r.Context(), b31VisibleThreadSQL,
		sql.Named("post_id", postID), sql.Named("viewer_id", viewer))
	if err != nil {
		respond(w, 503, 50301, "持久化服务暂不可用", nil)
		return true
	}
	var threadID int64
	defer rows.Close()
	out := make([]b31ThreadPost, 0)
	for rows.Next() {
		var post b31ThreadPost
		var ts sql.NullTime
		if err := rows.Scan(&post.ID, &post.AuthorID, &post.ThreadID, &post.ThreadPosition, &post.Content, &post.Visibility, &ts); err != nil {
			respond(w, 500, 50001, "服务器内部错误", nil)
			return true
		}
		if formatted := profileDate(ts); formatted != nil {
			post.CreatedAt = *formatted
		}
		out = append(out, post)
	}
	if rows.Err() != nil {
		respond(w, 503, 50301, "持久化服务暂不可用", nil)
		return true
	}
	for _, post := range out {
		if post.ID == postID {
			threadID = post.ThreadID
			break
		}
	}
	if threadID == 0 {
		respond(w, 404, 40401, "帖子串联不存在", nil)
		return true
	}
	w.Header().Set("Cache-Control", "private, no-store")
	respond(w, 200, 200, "success", map[string]any{"threadId": threadID, "posts": out})
	return true
}

func b31OracleGetNotifPrefs(w http.ResponseWriter, r *http.Request, codec *auth.TokenManager, repository SessionRepository, conn *sql.Conn) bool {
	user, ok := interactionActor(w, r, codec, repository)
	if !ok {
		return true
	}
	prefs, err := b31OracleReadNotifPrefs(r.Context(), conn, user)
	if err != nil {
		respond(w, 500, 50001, "服务器内部错误", nil)
		return true
	}
	respond(w, 200, 200, "success", prefs)
	return true
}

const b31ReadNotifPrefsSQL = `SELECT user_id, mentions, replies, likes, follows, direct_messages, group_events, push_enabled, quiet_hours_enabled, quiet_start, quiet_end, timezone, updated_at
		 FROM n_user_notif_prefs WHERE user_id = :user_id`

func b31OracleReadNotifPrefs(ctx context.Context, q interface {
	QueryRowContext(context.Context, string, ...any) *sql.Row
}, user int64) (b31NotificationPrefs, error) {
	var prefs b31NotificationPrefs
	var m, rep, lk, fl, dm, ge, pe, qh int
	var updated sql.NullTime
	err := q.QueryRowContext(ctx,
		b31ReadNotifPrefsSQL,
		sql.Named("user_id", user),
	).Scan(&prefs.UserID, &m, &rep, &lk, &fl, &dm, &ge, &pe, &qh, &prefs.QuietStart, &prefs.QuietEnd, &prefs.Timezone, &updated)
	if errors.Is(err, sql.ErrNoRows) {
		return defaultNotificationPrefsGo(user), nil
	}
	if err != nil {
		return prefs, err
	}
	prefs.Mentions = m == 1
	prefs.Replies = rep == 1
	prefs.Likes = lk == 1
	prefs.Follows = fl == 1
	prefs.DirectMessages = dm == 1
	prefs.GroupEvents = ge == 1
	prefs.PushEnabled = pe == 1
	prefs.QuietHoursEnabled = qh == 1
	if ts := profileDate(updated); ts != nil {
		prefs.UpdatedAt = *ts
	}
	return prefs, nil
}

func b31OraclePatchNotifPrefs(w http.ResponseWriter, r *http.Request, codec *auth.TokenManager, repository SessionRepository, conn *sql.Conn) bool {
	user, ok := interactionActor(w, r, codec, repository)
	if !ok {
		return true
	}
	body, ok := readLoginBody(r)
	if !ok {
		respond(w, 422, 42201, "请求体必须是 JSON 对象", nil)
		return true
	}
	boolCols := [][2]string{
		{"mentions", "mentions"},
		{"replies", "replies"},
		{"likes", "likes"},
		{"follows", "follows"},
		{"directMessages", "direct_messages"},
		{"groupEvents", "group_events"},
		{"pushEnabled", "push_enabled"},
		{"quietHoursEnabled", "quiet_hours_enabled"},
	}
	clauses := make([]string, 0, 11)
	args := []any{sql.Named("user_id", user)}
	for _, pair := range boolCols {
		if raw, exists := body[pair[0]]; exists {
			b, isBool := raw.(bool)
			if !isBool {
				respond(w, 422, 42201, pair[0]+" 必须为布尔值", nil)
				return true
			}
			v := 0
			if b {
				v = 1
			}
			clauses = append(clauses, pair[1]+" = :"+pair[1])
			args = append(args, sql.Named(pair[1], v))
		}
	}
	if raw, exists := body["quietStart"]; exists {
		s, isStr := raw.(string)
		if !isStr {
			respond(w, 422, 42201, "时间格式必须为 HH:MM", nil)
			return true
		}
		if _, err := parseHhMmMinutesGo(s); err != nil {
			respond(w, 422, 42201, err.Error(), nil)
			return true
		}
		clauses = append(clauses, "quiet_start = :quiet_start")
		args = append(args, sql.Named("quiet_start", s))
	}
	if raw, exists := body["quietEnd"]; exists {
		s, isStr := raw.(string)
		if !isStr {
			respond(w, 422, 42201, "时间格式必须为 HH:MM", nil)
			return true
		}
		if _, err := parseHhMmMinutesGo(s); err != nil {
			respond(w, 422, 42201, err.Error(), nil)
			return true
		}
		clauses = append(clauses, "quiet_end = :quiet_end")
		args = append(args, sql.Named("quiet_end", s))
	}
	if raw, exists := body["timezone"]; exists {
		s, isStr := raw.(string)
		if !isStr || !isValidIANATZGo(s) {
			respond(w, 422, 42201, "timezone 必须为合法 IANA 时区标识", nil)
			return true
		}
		clauses = append(clauses, "timezone = :timezone")
		args = append(args, sql.Named("timezone", s))
	}

	tx, err := conn.BeginTx(r.Context(), nil)
	if err != nil {
		respond(w, 500, 50001, "服务器内部错误", nil)
		return true
	}
	defer tx.Rollback()
	if _, err := tx.ExecContext(r.Context(),
		`MERGE INTO n_user_notif_prefs p USING (SELECT :user_id AS user_id FROM dual) src ON (p.user_id = src.user_id) WHEN NOT MATCHED THEN INSERT (user_id) VALUES (src.user_id)`,
		sql.Named("user_id", user),
	); err != nil {
		respond(w, 500, 50001, "服务器内部错误", nil)
		return true
	}
	if len(clauses) > 0 {
		if _, err := tx.ExecContext(r.Context(), "UPDATE n_user_notif_prefs SET "+strings.Join(clauses, ", ")+", updated_at = CURRENT_TIMESTAMP WHERE user_id = :user_id", args...); err != nil {
			respond(w, 500, 50001, "服务器内部错误", nil)
			return true
		}
	}
	prefs, err := b31OracleReadNotifPrefs(r.Context(), tx, user)
	if err != nil || tx.Commit() != nil {
		respond(w, 500, 50001, "服务器内部错误", nil)
		return true
	}
	respond(w, 200, 200, "success", prefs)
	return true
}

// Project only public fields. Native rows never expose the storage marker,
// device token, browser keys or user agent in either POST or GET responses.
const pushPublicSQL = `SELECT subscription_id, user_id, NVL(platform,'web_push'),
 CASE WHEN NVL(platform,'web_push')='web_push' THEN endpoint END,
 CASE WHEN NVL(platform,'web_push')='web_push' THEN user_agent END,
 created_at, updated_at FROM n_push_subscriptions`

const pushLegacySQL = `SELECT subscription_id, user_id, 'web_push', endpoint, user_agent, created_at, updated_at FROM n_push_subscriptions`

func scanPushRegistration(row notificationScanner) (b31PushSubscription, error) {
	var sub b31PushSubscription
	var endpoint, ua sql.NullString
	var createdAt, updatedAt sql.NullTime
	if err := row.Scan(&sub.ID, &sub.UserID, &sub.Platform, &endpoint, &ua, &createdAt, &updatedAt); err != nil {
		return sub, err
	}
	switch sub.Platform {
	case "web_push":
		sub.Endpoint, sub.UserAgent = endpoint.String, ua.String
	case "fcm", "apns":
		sub.HasDeviceToken = true
	default:
		return sub, errSessionStore
	}
	if ts := profileDate(createdAt); ts != nil {
		sub.CreatedAt = *ts
	}
	if ts := profileDate(updatedAt); ts != nil {
		sub.UpdatedAt = *ts
	}
	return sub, nil
}

func b31OracleListPushSubs(w http.ResponseWriter, r *http.Request, codec *auth.TokenManager, repository SessionRepository, conn *sql.Conn) bool {
	user, ok := interactionActor(w, r, codec, repository)
	if !ok {
		return true
	}
	const list = ` WHERE user_id = :user_id ORDER BY created_at ASC`
	rows, err := conn.QueryContext(r.Context(), pushPublicSQL+list, sql.Named("user_id", user))
	if oracleErrorCode(err, "ORA-00904") {
		rows, err = conn.QueryContext(r.Context(), pushLegacySQL+list, sql.Named("user_id", user))
	}
	if err != nil {
		respond(w, 500, 50001, "服务器内部错误", nil)
		return true
	}
	defer rows.Close()
	out := make([]b31PushSubscription, 0)
	for rows.Next() {
		sub, err := scanPushRegistration(rows)
		if err != nil || sub.UserID != user {
			respond(w, 500, 50001, "服务器内部错误", nil)
			return true
		}
		out = append(out, sub)
	}
	if rows.Err() != nil {
		respond(w, 500, 50001, "服务器内部错误", nil)
		return true
	}
	respond(w, 200, 200, "success", out)
	return true
}

// Lock the account before checking any device, even on first registration.
func beginPushWrite(ctx context.Context, conn *sql.Conn, user int64) (*sql.Tx, error) {
	tx, err := conn.BeginTx(ctx, nil)
	if err != nil {
		return nil, err
	}
	var owner int64
	err = tx.QueryRowContext(ctx, `SELECT user_id FROM n_users WHERE user_id = :user_id FOR UPDATE WAIT 5`,
		sql.Named("user_id", user),
	).Scan(&owner)
	if err != nil {
		_ = tx.Rollback()
		return nil, err
	}
	return tx, nil
}

func insertPushRegistration(ctx context.Context, tx *sql.Tx, id string, user int64, sub b31PushSubscription) (sql.Result, error) {
	if sub.HasDeviceToken {
		// B31's catalog requires three non-null browser fields and a globally
		// unique endpoint. Use a non-routable marker unrelated to the token.
		// A unique index on device_token arbitrates simultaneous owner claims.
		return tx.ExecContext(ctx, `INSERT /*+ IGNORE_ROW_ON_DUPKEY_INDEX(n_push_subscriptions (device_token)) */ INTO n_push_subscriptions
		 (subscription_id,user_id,platform,device_token,endpoint,p256dh,auth_secret)
		 VALUES (:subscription_id,:user_id,:platform,:device_token,:marker,'-','-')`,
			sql.Named("subscription_id", id), sql.Named("user_id", user), sql.Named("platform", sub.Platform),
			sql.Named("device_token", sub.deviceToken), sql.Named("marker", "native:"+id))
	}
	// Pre-D3 schemas and migrated rows both default to web_push.
	return tx.ExecContext(ctx,
		`INSERT /*+ IGNORE_ROW_ON_DUPKEY_INDEX(n_push_subscriptions, uq_push_endpoint) */ INTO n_push_subscriptions (subscription_id, user_id, endpoint, p256dh, auth_secret, user_agent)
		 VALUES (:subscription_id, :user_id, :endpoint, :p256dh, :auth_secret, :user_agent)`,
		sql.Named("subscription_id", id), sql.Named("user_id", user), sql.Named("endpoint", sub.Endpoint),
		sql.Named("p256dh", sub.p256dh), sql.Named("auth_secret", sub.auth), sql.Named("user_agent", sub.UserAgent))
}

func renewPushRegistration(ctx context.Context, tx *sql.Tx, id string, user int64, sub b31PushSubscription) (sql.Result, error) {
	if sub.HasDeviceToken {
		return tx.ExecContext(ctx, `UPDATE n_push_subscriptions SET updated_at=CURRENT_TIMESTAMP
		 WHERE subscription_id=:subscription_id AND user_id=:user_id AND platform=:platform AND device_token=:device_token`,
			sql.Named("subscription_id", id), sql.Named("user_id", user), sql.Named("platform", sub.Platform), sql.Named("device_token", sub.deviceToken))
	}
	return tx.ExecContext(ctx,
		`UPDATE n_push_subscriptions SET p256dh = :p256dh, auth_secret = :auth_secret, user_agent = COALESCE(:user_agent, user_agent), updated_at = CURRENT_TIMESTAMP WHERE subscription_id = :subscription_id AND user_id = :user_id`,
		sql.Named("p256dh", sub.p256dh), sql.Named("auth_secret", sub.auth), sql.Named("user_agent", sub.UserAgent),
		sql.Named("subscription_id", id), sql.Named("user_id", user))
}

func b31OracleUpsertPushSub(w http.ResponseWriter, r *http.Request, codec *auth.TokenManager, repository SessionRepository, conn *sql.Conn) bool {
	user, ok := interactionActor(w, r, codec, repository)
	if !ok {
		return true
	}
	body, ok := readLoginBody(r)
	if !ok {
		respond(w, 422, 42201, "请求体必须是 JSON 对象", nil)
		return true
	}
	sub, err := parsePushRegistration(body, r.Header.Get("User-Agent"))
	if err != nil {
		respond(w, 422, 42201, err.Error(), nil)
		return true
	}

	tx, err := beginPushWrite(r.Context(), conn, user)
	if err != nil {
		respond(w, 503, 50301, "推送订阅暂不可用", nil)
		return true
	}
	defer tx.Rollback()

	var subID string
	if sub.HasDeviceToken {
		err = tx.QueryRowContext(r.Context(), `SELECT subscription_id FROM n_push_subscriptions
		 WHERE user_id = :user_id AND platform = :platform AND device_token = :device_token`,
			sql.Named("user_id", user), sql.Named("platform", sub.Platform), sql.Named("device_token", sub.deviceToken)).Scan(&subID)
	} else {
		err = tx.QueryRowContext(r.Context(), `SELECT subscription_id FROM n_push_subscriptions WHERE user_id = :user_id AND endpoint = :endpoint`,
			sql.Named("user_id", user), sql.Named("endpoint", sub.Endpoint),
		).Scan(&subID)
	}
	if errors.Is(err, sql.ErrNoRows) {
		var cnt int
		if err := tx.QueryRowContext(r.Context(), `SELECT COUNT(*) FROM n_push_subscriptions WHERE user_id = :user_id`, sql.Named("user_id", user)).Scan(&cnt); err != nil {
			respond(w, 500, 50001, "服务器内部错误", nil)
			return true
		}
		if cnt >= b31MaxPushSubscriptionsPerUser {
			respond(w, 422, 42201, "单个用户最多绑定 10 个 Push 订阅", nil)
			return true
		}
		subID = b31NewID()
		result, err := insertPushRegistration(r.Context(), tx, subID, user, sub)
		if oracleErrorCode(err, "ORA-00001") {
			respond(w, 422, 42201, "请先解除原订阅，再重新登记", nil)
			return true
		}
		if err != nil {
			respond(w, 500, 50001, "服务器内部错误", nil)
			return true
		}
		rows, err := result.RowsAffected()
		if err != nil || rows < 0 || rows > 1 {
			respond(w, 503, 50301, "推送订阅暂不可用", nil)
			return true
		}
		if rows == 0 {
			respond(w, 422, 42201, "请先解除原订阅，再重新登记", nil)
			return true
		}
	} else if err == nil {
		result, err := renewPushRegistration(r.Context(), tx, subID, user, sub)
		if err != nil {
			respond(w, 500, 50001, "服务器内部错误", nil)
			return true
		}
		if rows, err := result.RowsAffected(); err != nil || rows != 1 {
			respond(w, 503, 50301, "推送订阅暂不可用", nil)
			return true
		}
	} else {
		respond(w, 500, 50001, "服务器内部错误", nil)
		return true
	}

	const byID = ` WHERE subscription_id = :subscription_id AND user_id = :user_id`
	read := func(query string) (b31PushSubscription, error) {
		return scanPushRegistration(tx.QueryRowContext(r.Context(), query+byID,
			sql.Named("subscription_id", subID), sql.Named("user_id", user)))
	}
	saved, err := read(pushPublicSQL)
	if !sub.HasDeviceToken && oracleErrorCode(err, "ORA-00904") {
		saved, err = read(pushLegacySQL)
	}
	if err != nil || saved.UserID != user || saved.ID != subID || saved.Platform != sub.Platform || tx.Commit() != nil {
		respond(w, 500, 50001, "服务器内部错误", nil)
		return true
	}
	respond(w, 200, 200, "success", saved)
	return true
}

func b31OracleDeletePushSub(w http.ResponseWriter, r *http.Request, codec *auth.TokenManager, repository SessionRepository, conn *sql.Conn, id string) bool {
	if id == "" || strings.Contains(id, "/") {
		return false
	}
	user, ok := interactionActor(w, r, codec, repository)
	if !ok {
		return true
	}
	tx, err := beginPushWrite(r.Context(), conn, user)
	if err != nil {
		respond(w, 503, 50301, "推送订阅暂不可用", nil)
		return true
	}
	defer tx.Rollback()
	result, err := tx.ExecContext(r.Context(), `DELETE FROM n_push_subscriptions WHERE subscription_id = :id AND user_id = :user_id`,
		sql.Named("id", id), sql.Named("user_id", user),
	)
	if err != nil {
		respond(w, 500, 50001, "服务器内部错误", nil)
		return true
	}
	removed, err := result.RowsAffected()
	if err == nil && removed == 0 {
		respond(w, 404, 40401, "Push 订阅不存在", nil)
		return true
	}
	if err != nil || removed != 1 || tx.Commit() != nil {
		respond(w, 503, 50301, "推送订阅暂不可用", nil)
		return true
	}
	respond(w, 200, 200, "success", map[string]any{"deleted": true, "id": id})
	return true
}

// The job columns are TIMESTAMP without a zone. The manifest, both stored
// values and the API must refer to one database UTC sample.
const b31ExportTimeMask = `'YYYY-MM-DD"T"HH24:MI:SS.FF3"Z"'`
const b31ExportTimeLayout = "2006-01-02T15:04:05.000Z"
const b31ExportExpired = `(status = 'expired' OR expires_at <= SYS_EXTRACT_UTC(SYSTIMESTAMP))`

func b31ExportTimes(ctx context.Context, tx *sql.Tx) (string, string, error) {
	var sample string
	err := tx.QueryRowContext(ctx, `SELECT TO_CHAR(SYS_EXTRACT_UTC(SYSTIMESTAMP), `+b31ExportTimeMask+`) AS export_utc FROM dual`).Scan(&sample)
	if err != nil {
		return "", "", err
	}
	now, err := time.Parse(b31ExportTimeLayout, sample)
	if err != nil {
		return "", "", err
	}
	return sample, now.Add(b31ExportTTL).Format(b31ExportTimeLayout), nil
}

func b31ExpireExport(ctx context.Context, conn *sql.Conn, user int64, id string) error {
	tx, err := conn.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	result, err := tx.ExecContext(ctx,
		`UPDATE n_account_export_jobs SET status = 'expired', artifact_bytes = NULL, payload_base64 = NULL, last_error_code = NULL, failed_at = NULL
		 WHERE job_id = :job_id AND user_id = :user_id AND `+b31ExportExpired,
		sql.Named("job_id", id), sql.Named("user_id", user))
	if err != nil {
		return err
	}
	count, err := result.RowsAffected()
	if err != nil || count != 1 {
		return errors.New("failed to expire one export job")
	}
	return tx.Commit()
}

func b31OracleCreateExport(w http.ResponseWriter, r *http.Request, codec *auth.TokenManager, repository SessionRepository, conn *sql.Conn) bool {
	user, ok := interactionActor(w, r, codec, repository)
	if !ok {
		return true
	}
	body, ok := readLoginBody(r)
	if !ok {
		respond(w, 422, 42201, "请求体必须是 JSON 对象", nil)
		return true
	}
	format, _ := body["format"].(string)
	if format != "json" && format != "markdown" && format != "zip" {
		respond(w, 422, 42201, "导出格式仅支持 json、markdown 或 zip", nil)
		return true
	}
	tx, err := conn.BeginTx(r.Context(), nil)
	if err != nil {
		respond(w, 503, 50301, "导出服务暂不可用", nil)
		return true
	}
	defer tx.Rollback()
	var lockedUser int64
	if err := tx.QueryRowContext(r.Context(), `SELECT user_id FROM n_users WHERE user_id = :user_id FOR UPDATE`, sql.Named("user_id", user)).Scan(&lockedUser); err != nil {
		respond(w, 503, 50301, "导出服务暂不可用", nil)
		return true
	}
	_, err = tx.ExecContext(r.Context(),
		`UPDATE n_account_export_jobs SET status = 'expired', artifact_bytes = NULL, payload_base64 = NULL, last_error_code = NULL, failed_at = NULL WHERE user_id = :user_id AND `+b31ExportExpired+`
		 AND (status != 'expired' OR artifact_bytes IS NOT NULL OR payload_base64 IS NOT NULL)`,
		sql.Named("user_id", user),
	)
	if err != nil {
		respond(w, 503, 50301, "导出服务暂不可用", nil)
		return true
	}
	var activeID string
	err = tx.QueryRowContext(r.Context(), `SELECT job_id FROM n_account_export_jobs WHERE user_id = :user_id AND status IN ('pending','running') FETCH FIRST 1 ROWS ONLY`, sql.Named("user_id", user)).Scan(&activeID)
	if err == nil {
		respond(w, 409, 40901, "已有进行中的导出任务", nil)
		return true
	}
	if !errors.Is(err, sql.ErrNoRows) {
		respond(w, 503, 50301, "导出服务暂不可用", nil)
		return true
	}
	if exportQueueEnabled() {
		job, err := enqueueAccountExport(r.Context(), tx, user, format)
		if err != nil || tx.Commit() != nil {
			respond(w, 503, 50301, "导出服务暂不可用", nil)
			return true
		}
		respond(w, 200, 200, "success", job)
		return true
	}
	snapshot, err := readAccountExport(r.Context(), tx, user)
	if err != nil {
		respond(w, 503, 50301, "导出服务暂不可用", nil)
		return true
	}
	createdAt, expiresAt, err := b31ExportTimes(r.Context(), tx)
	if err != nil {
		respond(w, 503, 50301, "导出服务暂不可用", nil)
		return true
	}
	payload, ct, err := b31BuildExportPayload(user, format, createdAt, snapshot)
	if err != nil {
		respond(w, 503, 50301, "导出服务暂不可用", nil)
		return true
	}
	jobID := b31NewID()
	n := len(payload)
	result, err := tx.ExecContext(r.Context(),
		`INSERT INTO n_account_export_jobs (job_id, user_id, export_format, status, content_type, artifact_bytes, payload_base64, created_at, expires_at)
		 VALUES (:job_id, :user_id, :export_format, 'ready', :content_type, :artifact_bytes, :payload_base64,
		         TO_TIMESTAMP(:created_at, `+b31ExportTimeMask+`), TO_TIMESTAMP(:expires_at, `+b31ExportTimeMask+`))`,
		sql.Named("job_id", jobID), sql.Named("user_id", user), sql.Named("export_format", format),
		sql.Named("content_type", ct), sql.Named("artifact_bytes", n), sql.Named("payload_base64", base64.StdEncoding.EncodeToString(payload)),
		sql.Named("created_at", createdAt), sql.Named("expires_at", expiresAt),
	)
	if err != nil {
		respond(w, 503, 50301, "导出服务暂不可用", nil)
		return true
	}
	count, err := result.RowsAffected()
	if err != nil || count != 1 || tx.Commit() != nil {
		respond(w, 503, 50301, "导出服务暂不可用", nil)
		return true
	}
	respond(w, 200, 200, "success", &b31ExportJob{
		ID: jobID, UserID: user, Format: format, Status: "ready",
		CreatedAt: createdAt, ExpiresAt: expiresAt, ArtifactBytes: &n,
	})
	return true
}

func b31OracleGetExport(w http.ResponseWriter, r *http.Request, codec *auth.TokenManager, repository SessionRepository, conn *sql.Conn, id string) bool {
	if id == "" || strings.Contains(id, "/") {
		return false
	}
	user, ok := interactionActor(w, r, codec, repository)
	if !ok {
		return true
	}
	if id == "latest" {
		err := conn.QueryRowContext(r.Context(), latestAccountExportSQL, sql.Named("user_id", user)).Scan(&id)
		if errors.Is(err, sql.ErrNoRows) {
			respond(w, 404, 40401, "导出任务不存在", nil)
			return true
		}
		if err != nil {
			respond(w, 503, 50301, "导出服务暂不可用", nil)
			return true
		}
	}
	var job b31ExportJob
	var artifactBytes sql.NullInt64
	var code, failedAt sql.NullString
	var expired int
	err := conn.QueryRowContext(r.Context(),
		`SELECT job_id, user_id, export_format, status, artifact_bytes,
		        TO_CHAR(created_at, `+b31ExportTimeMask+`), TO_CHAR(expires_at, `+b31ExportTimeMask+`),
		        last_error_code, TO_CHAR(failed_at, `+b31ExportTimeMask+`),
		        CASE WHEN `+b31ExportExpired+` THEN 1 ELSE 0 END
		   FROM n_account_export_jobs WHERE job_id = :job_id AND user_id = :user_id`,
		sql.Named("job_id", id), sql.Named("user_id", user),
	).Scan(&job.ID, &job.UserID, &job.Format, &job.Status, &artifactBytes, &job.CreatedAt, &job.ExpiresAt, &code, &failedAt, &expired)
	if errors.Is(err, sql.ErrNoRows) {
		respond(w, 404, 40401, "导出任务不存在", nil)
		return true
	}
	if err != nil {
		respond(w, 503, 50301, "导出服务暂不可用", nil)
		return true
	}
	if expired == 1 {
		if err := b31ExpireExport(r.Context(), conn, user, id); err != nil {
			respond(w, 503, 50301, "导出服务暂不可用", nil)
			return true
		}
		job.Status = "expired"
		job.ArtifactBytes = nil
	} else if job.Status == "failed" {
		if code.String == exportFailedCode {
			job.ErrorCode = &code.String
		}
		if failedAt.Valid {
			job.FailedAt = &failedAt.String
		}
	} else if job.Status == "ready" && artifactBytes.Valid {
		v := int(artifactBytes.Int64)
		job.ArtifactBytes = &v
	}
	respond(w, 200, 200, "success", job)
	return true
}

func b31OracleDownloadExport(w http.ResponseWriter, r *http.Request, codec *auth.TokenManager, repository SessionRepository, conn *sql.Conn, id string) bool {
	if id == "" || strings.Contains(id, "/") {
		return false
	}
	user, ok := interactionActor(w, r, codec, repository)
	if !ok {
		return true
	}
	var status string
	var contentType, payloadB64 sql.NullString
	var artifactBytes sql.NullInt64
	var expired int
	err := conn.QueryRowContext(r.Context(),
		`SELECT status, content_type, payload_base64, artifact_bytes,
		        CASE WHEN `+b31ExportExpired+` THEN 1 ELSE 0 END
		   FROM n_account_export_jobs WHERE job_id = :job_id AND user_id = :user_id`,
		sql.Named("job_id", id), sql.Named("user_id", user),
	).Scan(&status, &contentType, &payloadB64, &artifactBytes, &expired)
	if errors.Is(err, sql.ErrNoRows) {
		respond(w, 404, 40401, "导出任务不存在", nil)
		return true
	}
	if err != nil {
		respond(w, 503, 50301, "导出服务暂不可用", nil)
		return true
	}
	if expired == 1 {
		if err := b31ExpireExport(r.Context(), conn, user, id); err != nil {
			respond(w, 503, 50301, "导出服务暂不可用", nil)
			return true
		}
		respond(w, 410, 41001, "导出链接已过期并清理", nil)
		return true
	}
	if status != "ready" {
		respond(w, 409, 40901, "导出任务尚未就绪", nil)
		return true
	}
	raw, decErr := base64.StdEncoding.DecodeString(payloadB64.String)
	if decErr != nil || !contentType.Valid || !payloadB64.Valid || !artifactBytes.Valid || len(raw) == 0 || int64(len(raw)) != artifactBytes.Int64 || base64.StdEncoding.EncodeToString(raw) != payloadB64.String {
		respond(w, 503, 50301, "导出服务暂不可用", nil)
		return true
	}
	w.Header().Set("Content-Type", contentType.String)
	w.WriteHeader(http.StatusOK)
	_, _ = w.Write(raw)
	return true
}
