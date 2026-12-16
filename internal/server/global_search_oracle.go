// 本文件实现全局搜索在 Oracle 数据库上的多实体候选召回查询（posts/users/groups/tags）及封禁会话甄别。
// 查询在数据库侧强制执行账号活跃态、可见性函数及双向拉黑/静音过滤，并通过宽召回配合 Go 层精确 NFC 匹配避免字符集偏差。
// 同时支持按 source_id 精确回查单条实体，供热搜榜实时校验来源是否仍对外公开且对当前查看者可见。
package server

import (
	"context"
	"database/sql"
	"errors"
	"strings"

	"github.com/Cthaat/NekoTribe/backend-go/internal/auth"
)

// Every search branch joins the identity responsible for the visible label as
// u. Bind the verified viewer once through the CTE, including NULL for guests.
// searchActorFilter 约束展示标签对应用户 u 必须处于正常活跃状态，且与查看者之间不存在双向拉黑或未过期静音关系。
const searchActorFilter = `u.is_active=1 AND u.status='active'
 AND NOT EXISTS (SELECT 1 FROM n_user_blocks b
 WHERE (b.user_id=v.id AND b.target_user_id=u.user_id)
 OR (b.target_user_id=v.id AND b.user_id=u.user_id))
 AND NOT EXISTS (SELECT 1 FROM n_user_mutes m
 WHERE m.user_id=v.id AND m.target_user_id=u.user_id
 AND (m.expires_at IS NULL OR m.expires_at>CURRENT_TIMESTAMP))`

// searchPostFrom 封装帖子检索公共 FROM/WHERE 片段，校验帖子未删除且满足数据库可见性函数与作者关系过滤。
const searchPostFrom = ` FROM n_posts p JOIN n_users u ON u.user_id=p.author_id
 CROSS JOIN viewer v WHERE p.is_deleted=0 AND fn_can_view_post(v.id,p.post_id)=1 AND ` + searchActorFilter

// searchPublicPost 计算帖子是否对匿名访客完全公开，用以判定该命中源能否计入全局热搜统计。
const searchPublicPost = `CASE WHEN p.visibility='public' AND fn_can_view_post(NULL,p.post_id)=1 THEN 1 ELSE 0 END`

// The ASCII fast path binds an escaped LIKE pattern. Non-ASCII stored text
// can match after NFC composition; keep those rows for exact Go verification.
// This preserves the full CLOB (including matches beyond the first 4000 chars).
// searchCandidate 构造数据库初筛条件：ASCII 文本走转义 LIKE 快速匹配，非 ASCII 行全部放行交由 Go 层做精确 NFC 比对。
func searchCandidate(field string) string {
	return `(LOWER(` + field + `) LIKE :pattern ESCAPE '\' OR REGEXP_LIKE(` + field + `,'[^ -~]','c'))`
}

// searchLikeEscape 转义 LIKE 通配符与反斜杠，确保用户输入的百分号/下划线按字面量匹配。
var searchLikeEscape = strings.NewReplacer(`\`, `\\`, "%", `\%`, "_", `\_`)

// searchSourceStatement 按实体类型拼装带 viewer CTE 的检索 SQL；narrow 为真时追加精确 source_id 过滤用于热搜源复核。
func searchSourceStatement(kind string, narrow bool) string {
	var id, body string
	switch kind {
	case "posts":
		id = "p.post_id"
		body = "SELECT TO_CHAR(p.post_id,'TM9'),p.content,NULL," + searchPublicPost + searchPostFrom +
			" AND " + searchCandidate("p.content")
	case "users":
		id = "u.user_id"
		body = `SELECT TO_CHAR(u.user_id,'TM9'),u.username,u.display_name,1
 FROM v_user_profile_public u CROSS JOIN viewer v WHERE ` + searchActorFilter + " AND (" + searchCandidate("u.username") + " OR " + searchCandidate("u.display_name") + ")"
	case "groups":
		id = "g.group_id"
		body = `SELECT TO_CHAR(g.group_id,'TM9'),g.group_name,NULL,CASE WHEN g.privacy='public' THEN 1 ELSE 0 END
 FROM v_group_details g JOIN n_users u ON u.user_id=g.owner_id CROSS JOIN viewer v
 WHERE g.is_active=1 AND g.is_deleted=0 AND (g.privacy='public' OR EXISTS
 (SELECT 1 FROM n_group_members m WHERE m.group_id=g.group_id AND m.user_id=v.id AND m.status='active'))
 AND ` + searchActorFilter + " AND " + searchCandidate("g.group_name")
	case "tags":
		// Group canonical names after visibility filtering. A tag needs at least
		// one currently visible backing post. MAX reports public provenance.
		id = "COMPOSE(LTRIM(t.name,'#'))"
		body = "SELECT " + id + "," + id + ",NULL,MAX(" + searchPublicPost + ")" +
			strings.Replace(searchPostFrom, " CROSS JOIN viewer", ` JOIN n_post_tags pt ON pt.post_id=p.post_id
 JOIN n_tags t ON t.tag_id=pt.tag_id CROSS JOIN viewer`, 1) + " AND " + searchCandidate("t.name")
	default:
		return ""
	}
	if narrow {
		if kind == "tags" {
			body += " AND " + id + "=:source_id"
		} else {
			body += " AND " + id + "=TO_NUMBER(:source_id)"
		}
	}
	if kind == "tags" {
		body += " GROUP BY " + id
	}
	return "WITH viewer AS (SELECT CAST(:viewer_id AS NUMBER) AS id FROM dual) " + body
}

// VisitSearch 执行指定实体类型的候选查询并流式回调每条有效记录（id、主展示文本、备选展示文本及是否公开）。
func (s OracleSessions) VisitSearch(ctx context.Context, viewer int64, kind, term, sourceID string, visit func(id, primary, alternate string, public bool)) error {
	query := searchSourceStatement(kind, sourceID != "")
	if query == "" {
		return errSessionStore
	}
	// 访客（viewer <= 0）绑定 SQL NULL，交由 CTE 与可见性函数按匿名视角求值。
	var actor any
	if viewer > 0 {
		actor = viewer
	}
	args := []any{sql.Named("viewer_id", actor), sql.Named("pattern", "%"+searchLikeEscape.Replace(term)+"%")}
	if sourceID != "" {
		args = append(args, sql.Named("source_id", sourceID))
	}
	rows, err := s.DB.QueryContext(ctx, query, args...)
	if err != nil {
		return errSessionStore
	}
	defer rows.Close()
	for rows.Next() {
		var id, primary, alternate sql.NullString
		var public int
		if err := rows.Scan(&id, &primary, &alternate, &public); err != nil {
			return errSessionStore
		}
		if id.Valid && id.String != "" {
			visit(id.String, primary.String, alternate.String, public == 1)
		}
	}
	if rows.Err() != nil {
		return errSessionStore
	}
	return nil
}

// Touch deliberately excludes forbidden accounts. Distinguish only an
// otherwise valid matching live session, never an expired or revoked token.
// SearchSessionForbidden 判断未过期且未撤销的会话是否仅因所属账号停用或非 active 状态被拒，用于区分 HTTP 403 与 401。
func (s OracleSessions) SearchSessionForbidden(ctx context.Context, c auth.Claims) (bool, error) {
	const query = `SELECT 1 FROM n_auth_sessions a JOIN n_users u ON u.user_id=a.user_id
 WHERE a.user_id=:user_id AND a.session_id=:session_id AND a.access_jti=:jti
 AND a.revoked_at IS NULL AND a.access_token_expires_at>CURRENT_TIMESTAMP
 AND (NVL(u.is_active,0)<>1 OR NVL(u.status,'disabled')<>'active')`
	var one int
	err := s.DB.QueryRowContext(ctx, query, sql.Named("user_id", c.UserID), sql.Named("session_id", c.SessionID), sql.Named("jti", c.JTI)).Scan(&one)
	if errors.Is(err, sql.ErrNoRows) {
		return false, nil
	}
	if err != nil {
		return false, errSessionStore
	}
	return one == 1, nil
}
