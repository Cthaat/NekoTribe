package server

import (
	"context"
	"database/sql"
	"errors"
	"strings"

	"github.com/Cthaat/NekoTribe/backend-go/internal/auth"
	"golang.org/x/text/unicode/norm"
)

// Every search branch joins the identity responsible for the visible label as
// u. Bind the verified viewer once through the CTE, including NULL for guests.
const searchActorFilter = `u.is_active=1 AND u.status='active'
 AND NOT EXISTS (SELECT 1 FROM n_user_blocks b
 WHERE (b.user_id=v.id AND b.target_user_id=u.user_id)
 OR (b.target_user_id=v.id AND b.user_id=u.user_id))
 AND NOT EXISTS (SELECT 1 FROM n_user_mutes m
 WHERE m.user_id=v.id AND m.target_user_id=u.user_id
 AND (m.expires_at IS NULL OR m.expires_at>CURRENT_TIMESTAMP))`

const searchPostFrom = ` FROM n_posts p JOIN n_users u ON u.user_id=p.author_id
 CROSS JOIN viewer v WHERE p.is_deleted=0 AND fn_can_view_post(v.id,p.post_id)=1 AND ` + searchActorFilter

const searchPublicPost = `CASE WHEN p.visibility='public' AND fn_can_view_post(NULL,p.post_id)=1 THEN 1 ELSE 0 END`

// The ASCII fast path binds an escaped LIKE pattern. Non-ASCII stored text
// can match after NFC composition; keep those rows for exact Go verification.
// This preserves the full CLOB (including matches beyond the first 4000 chars).
func searchCandidate(field string) string {
	return `(LOWER(` + field + `) LIKE :pattern ESCAPE '\' OR REGEXP_LIKE(` + field + `,'[^ -~]','c'))`
}

var searchLikeEscape = strings.NewReplacer(`\`, `\\`, "%", `\%`, "_", `\_`)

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
 FROM n_users u CROSS JOIN viewer v WHERE ` + searchActorFilter + " AND (" + searchCandidate("u.username") + " OR " + searchCandidate("u.display_name") + ")"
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

func (s OracleSessions) VisitSearch(ctx context.Context, viewer int64, kind, term, sourceID string, visit func(id, primary, alternate string, public bool)) error {
	query := searchSourceStatement(kind, sourceID != "")
	if query == "" {
		return errSessionStore
	}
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
			visit(norm.NFC.String(id.String), primary.String, alternate.String, public == 1)
		}
	}
	if rows.Err() != nil {
		return errSessionStore
	}
	return nil
}

// Touch deliberately excludes forbidden accounts. Distinguish only an
// otherwise valid matching live session, never an expired or revoked token.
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
