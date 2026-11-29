package server

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"os"
	"strings"
	"unicode/utf8"

	"github.com/Cthaat/NekoTribe/backend-go/internal/auth"
)

type unreadSummary struct {
	Notifications int64  `json:"notifications_unread"`
	Direct        int64  `json:"dm_unread"`
	Channels      int64  `json:"channel_unread"`
	Mentions      int64  `json:"mentions_unread"`
	Invitations   int64  `json:"group_invites_pending"`
	Moderation    int64  `json:"moderation_pending"`
	UpdatedAt     string `json:"updated_at"`
	sampledUTC    string
	nextExpiry    sql.NullString
	viewer        int64
	domain        sql.NullString
}

type unreadSummaryReader interface {
	readUnreadSummary(context.Context, int64, string) (unreadSummary, error)
}

// Keep the viewer, view-dependent counts and expiry predicates identical in
// cold reads and cache proofs. Each statement reads a single Oracle snapshot.
const unreadDataDomain = `CASE WHEN SYS_CONTEXT('USERENV','DB_UNIQUE_NAME') IS NOT NULL
 AND SYS_CONTEXT('USERENV','CON_ID') IS NOT NULL AND SYS_CONTEXT('USERENV','CURRENT_SCHEMA') IS NOT NULL
 AND SYS_CONTEXT('USERENV','SESSION_USER') IS NOT NULL THEN JSON_ARRAY(
 SYS_CONTEXT('USERENV','DB_UNIQUE_NAME'), SYS_CONTEXT('USERENV','CON_ID'),
 SYS_CONTEXT('USERENV','CURRENT_SCHEMA'), SYS_CONTEXT('USERENV','SESSION_USER')) END`

const unreadViewerSQL = `WITH viewer AS (
 SELECT u.user_id, u.username, u.email, SYSTIMESTAMP AS sampled, ` + unreadDataDomain + ` AS data_domain
 FROM n_users u WHERE u.user_id=:viewer AND u.is_active=1 AND u.status='active'
)`

const unreadInvitationsSQL = `invitations AS (
 SELECT COUNT(*) AS pending, MIN(inv.expires_at) AS next_expiry
 FROM v_group_invite_details inv JOIN n_groups g ON g.group_id=inv.group_id
 JOIN viewer v ON inv.invitee_id=v.user_id
 WHERE inv.status='pending' AND g.is_active=1 AND g.is_deleted=0
 AND (inv.max_uses IS NULL OR NVL(inv.used_count,0)<inv.max_uses)
 AND (inv.expires_at IS NULL OR inv.expires_at>=CAST(v.sampled AS TIMESTAMP(9)))
)`

const unreadDirectCountSQL = `(SELECT COUNT(*) FROM n_direct_conversations c
  JOIN v_user_profile_public p ON p.user_id=CASE WHEN c.user_low_id=v.user_id THEN c.user_high_id ELSE c.user_low_id END
  JOIN n_direct_messages m ON m.conversation_id=c.conversation_id
  LEFT JOIN n_direct_conversation_reads r ON r.conversation_id=c.conversation_id AND r.user_id=v.user_id
  WHERE (c.user_low_id=v.user_id OR c.user_high_id=v.user_id) AND c.is_deleted=0
  AND m.is_deleted=0 AND m.sender_id<>v.user_id AND m.message_id>NVL(r.last_read_message_id,0))`

const unreadSummarySQL = unreadViewerSQL + `, inbox AS (
 SELECT COUNT(*) AS notifications, COUNT(CASE WHEN n.type='mention' THEN 1 END) AS mentions
 FROM n_notifications n JOIN viewer v ON v.user_id=n.user_id
 WHERE n.deleted_at IS NULL AND n.is_read=0
), ` + unreadInvitationsSQL + `
SELECT i.notifications, i.mentions,
 ` + unreadDirectCountSQL + `,
 (SELECT COUNT(*) FROM n_group_members gm
  JOIN n_groups g ON gm.group_id=g.group_id AND g.is_active=1 AND g.is_deleted=0
  JOIN n_chat_channels c ON c.group_id=g.group_id AND c.is_deleted=0
  JOIN n_chat_messages m ON m.channel_id=c.channel_id AND m.is_deleted=0
  LEFT JOIN n_chat_channel_reads r ON r.channel_id=c.channel_id AND r.user_id=gm.user_id
  WHERE gm.user_id=v.user_id AND gm.status IN ('active','muted')
  AND (c.is_private=0 OR gm.role IN ('owner','admin','moderator')) AND m.message_id>NVL(r.last_read_message_id,0)),
 inv.pending,
 CASE WHEN EXISTS (SELECT 1 FROM JSON_TABLE(:admins,'$[*]' COLUMNS (account VARCHAR2(4000) PATH '$')) a
  WHERE a.account=LOWER(v.username) OR a.account=LOWER(v.email))
 THEN (SELECT COUNT(*) FROM n_moderation_cases WHERE status='pending') ELSE 0 END,
 TO_CHAR(SYS_EXTRACT_UTC(v.sampled),'YYYY-MM-DD"T"HH24:MI:SS.FF3"Z"'),
 TO_CHAR(SYS_EXTRACT_UTC(v.sampled),'YYYY-MM-DD"T"HH24:MI:SS.FF9"Z"'),
 TO_CHAR(inv.next_expiry,'YYYY-MM-DD"T"HH24:MI:SS.FF9'), v.data_domain
FROM viewer v CROSS JOIN inbox i CROSS JOIN invitations inv`

func unreadAdminJSON(accounts string) (string, error) {
	admins := make([]string, 0)
	for account := range conversationPolicy("", accounts).Accounts {
		admins = append(admins, account)
	}
	encoded, err := json.Marshal(admins)
	return string(encoded), err
}

func (s OracleSessions) readUnreadSummary(ctx context.Context, viewer int64, accounts string) (unreadSummary, error) {
	encoded, err := unreadAdminJSON(accounts)
	if err != nil {
		return unreadSummary{}, err
	}
	result := unreadSummary{viewer: viewer}
	err = s.DB.QueryRowContext(ctx, unreadSummarySQL, sql.Named("viewer", viewer), sql.Named("admins", string(encoded))).Scan(
		&result.Notifications, &result.Mentions, &result.Direct, &result.Channels,
		&result.Invitations, &result.Moderation, &result.UpdatedAt, &result.sampledUTC, &result.nextExpiry, &result.domain)
	return result, err
}

// All isolated instances must read the same deployment-owned, atomically
// replaced administrator list. A startup copy cannot establish current grants.
func unreadPolicyFile(path, platformAccounts string) func() (string, error) {
	ceiling := conversationPolicy("", platformAccounts).Accounts
	return func() (string, error) {
		f, err := os.Open(path)
		if err != nil {
			return "", err
		}
		defer f.Close()
		info, err := f.Stat()
		if err != nil || !info.Mode().IsRegular() {
			return "", errSessionStore
		}
		const limit = 1 << 16
		data, err := io.ReadAll(io.LimitReader(f, limit+1))
		if err != nil || len(data) > limit {
			return "", errSessionStore
		}
		live := strings.TrimSpace(string(data))
		if !utf8.Valid(data) || strings.IndexByte(live, 0) >= 0 {
			return "", errSessionStore
		}
		for account := range conversationPolicy("", live).Accounts {
			if !ceiling[account] {
				return "", errSessionStore
			}
		}
		return live, nil
	}
}

func authorizedUnreadSample(ctx context.Context, read unreadSummaryReader, user int64, policy func() (string, error)) (unreadSummary, error) {
	if policy == nil {
		return unreadSummary{}, errSessionStore
	}
	accounts, err := policy()
	if err != nil {
		return unreadSummary{}, errSessionStore
	}
	for attempt := 0; attempt < 2; attempt++ {
		sample, err := read.readUnreadSummary(ctx, user, accounts)
		if err != nil {
			return unreadSummary{}, err
		}
		current, err := policy()
		if err != nil {
			return unreadSummary{}, errSessionStore
		}
		if current == accounts {
			return sample, nil
		}
		accounts = current
	}
	return unreadSummary{}, errSessionStore
}

func unreadError(w http.ResponseWriter, r *http.Request, status int) {
	message := http.StatusText(status)
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	w.WriteHeader(status)
	_ = json.NewEncoder(w).Encode(map[string]any{
		"error": true, "url": r.URL.EscapedPath(), "statusCode": status,
		"statusMessage": message, "message": message,
		"data": map[string]any{"code": status*100 + 1, "message": message, "data": nil, "meta": nil},
	})
}

func getUnreadSummary(w http.ResponseWriter, r *http.Request, codec *auth.TokenManager, repository SessionRepository, config RefreshConfig) {
	claims, err := codec.Verify(accessToken(r), auth.Access)
	if err != nil {
		unreadError(w, r, http.StatusUnauthorized)
		return
	}
	rows, err := repository.Touch(r.Context(), claims)
	if err != nil {
		unreadError(w, r, http.StatusServiceUnavailable)
		return
	}
	if rows != 1 {
		unreadError(w, r, http.StatusUnauthorized)
		return
	}
	reader, ok := repository.(unreadSummaryReader)
	if !ok {
		unreadError(w, r, http.StatusServiceUnavailable)
		return
	}
	var first [1]byte
	hasBody := false
	if r.Body != nil {
		n, err := io.ReadFull(r.Body, first[:])
		hasBody = n != 0 || err != io.EOF
	}
	if r.URL.RawQuery != "" || hasBody {
		unreadError(w, r, http.StatusBadRequest)
		return
	}
	if config.unreadSamples != nil {
		reader = config.unreadSamples
	}
	sample, err := authorizedUnreadSample(r.Context(), reader, claims.UserID, config.unreadPolicy)
	if errors.Is(err, sql.ErrNoRows) {
		unreadError(w, r, http.StatusForbidden)
		return
	}
	if err != nil {
		unreadError(w, r, http.StatusServiceUnavailable)
		return
	}
	respond(w, http.StatusOK, 200, "ok", sample)
}
