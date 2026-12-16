// 本文件实现未读汇总接口（GET /api/v2/unread/summary）及其单快照 Oracle 聚合查询与动态管理员策略读取。
// 核心流程：校验访问令牌与会话活跃状态 -> 拒绝带查询参数或请求体的请求 -> 在前后双检管理员策略一致的前提下读取六类未读计数（支持经由 SCN 缓存包装器加速）。
// 关键不变量：冷读 SQL 与缓存证明 SQL 共享同一套数据域、视图与过期时间谓词，且单条 SQL 在同一 Oracle 快照下求值。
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

// unreadSummary 承载返回给客户端的六类未读计数及采样时间，
// 内部未导出字段保存高精度时间戳、最早邀请过期时间与 Oracle 数据域，专供 SCN 缓存证明使用。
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

// unreadSummaryReader 统一抽象直连数据库查询与带 SCN 证明缓存的未读汇总读取能力。
type unreadSummaryReader interface {
	readUnreadSummary(context.Context, int64, string) (unreadSummary, error)
}

// Keep the viewer, view-dependent counts and expiry predicates identical in
// cold reads and cache proofs. Each statement reads a single Oracle snapshot.
// unreadDataDomain 由数据库唯一名、容器 ID、当前 Schema 与会话用户拼接为 JSON 指纹，防止跨环境/Schema 误命中缓存。
const unreadDataDomain = `CASE WHEN SYS_CONTEXT('USERENV','DB_UNIQUE_NAME') IS NOT NULL
 AND SYS_CONTEXT('USERENV','CON_ID') IS NOT NULL AND SYS_CONTEXT('USERENV','CURRENT_SCHEMA') IS NOT NULL
 AND SYS_CONTEXT('USERENV','SESSION_USER') IS NOT NULL THEN JSON_ARRAY(
 SYS_CONTEXT('USERENV','DB_UNIQUE_NAME'), SYS_CONTEXT('USERENV','CON_ID'),
 SYS_CONTEXT('USERENV','CURRENT_SCHEMA'), SYS_CONTEXT('USERENV','SESSION_USER')) END`

// unreadViewerSQL 筛选当前活跃查看者并固定单次查询的采样时间戳与数据域。
const unreadViewerSQL = `WITH viewer AS (
 SELECT u.user_id, u.username, u.email, SYSTIMESTAMP AS sampled, ` + unreadDataDomain + ` AS data_domain
 FROM n_users u WHERE u.user_id=:viewer AND u.is_active=1 AND u.status='active'
)`

// unreadInvitationsSQL 统计活跃群组中尚未用尽且未过期的待处理邀请数及最早过期时间。
const unreadInvitationsSQL = `invitations AS (
 SELECT COUNT(*) AS pending, MIN(inv.expires_at) AS next_expiry
 FROM v_group_invite_details inv JOIN n_groups g ON g.group_id=inv.group_id
 JOIN viewer v ON inv.invitee_id=v.user_id
 WHERE inv.status='pending' AND g.is_active=1 AND g.is_deleted=0
 AND (inv.max_uses IS NULL OR NVL(inv.used_count,0)<inv.max_uses)
 AND (inv.expires_at IS NULL OR inv.expires_at>=CAST(v.sampled AS TIMESTAMP(9)))
)`

// unreadDirectCountSQL 统计对端公开资料可见且非本人发送的未读私信总数。
const unreadDirectCountSQL = `(SELECT COUNT(*) FROM n_direct_conversations c
  JOIN v_user_profile_public p ON p.user_id=CASE WHEN c.user_low_id=v.user_id THEN c.user_high_id ELSE c.user_low_id END
  JOIN n_direct_messages m ON m.conversation_id=c.conversation_id
  LEFT JOIN n_direct_conversation_reads r ON r.conversation_id=c.conversation_id AND r.user_id=v.user_id
  WHERE (c.user_low_id=v.user_id OR c.user_high_id=v.user_id) AND c.is_deleted=0
  AND m.is_deleted=0 AND m.sender_id<>v.user_id AND m.message_id>NVL(r.last_read_message_id,0))`

// unreadSummarySQL 在单个 Oracle 一致性快照内一次性汇总通知、提及、私信、可见群频道、群邀请与管理员待审核计数。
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

// unreadAdminJSON 将管理员账号策略串规范化去重后序列化为 JSON 数组，供 Oracle JSON_TABLE 绑定。
func unreadAdminJSON(accounts string) (string, error) {
	admins := make([]string, 0)
	for account := range conversationPolicy("", accounts).Accounts {
		admins = append(admins, account)
	}
	encoded, err := json.Marshal(admins)
	return string(encoded), err
}

// readUnreadSummary 直接向 Oracle 查询指定查看者在给定管理员策略下的未读汇总快照。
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
// unreadPolicyFile 返回按请求实时重读部署管理员策略文件的闭包，
// 通过普通文件检查、64 KiB 体积上限、UTF-8/空字节校验以及启动期 platformAccounts 权限天花板防止越权注入。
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
		// 实时策略只能是启动上限集合的子集，防止文件被改写后扩大管理员授权范围。
		for account := range conversationPolicy("", live).Accounts {
			if !ceiling[account] {
				return "", errSessionStore
			}
		}
		return live, nil
	}
}

// authorizedUnreadSample 在读取未读汇总前后双检管理员策略；
// 若查询期间策略发生原子替换则立即以新策略重试一次，最多两次仍不稳定时返回错误，确保审核待办计数与当前授权一致。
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

// unreadError 按 Nuxt 兼容错误信封输出未读汇总接口的 HTTP 错误响应。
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

// getUnreadSummary 处理 GET /api/v2/unread/summary 请求：
// 校验 Access Token 与会话活跃性、禁止任何查询参数或非空请求体，并经由仓储或 SCN 缓存返回当前用户的未读汇总。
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
	// 探测是否存在任意请求体字节，严格拒绝携带 query 参数或 body 的非规范 GET 请求。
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
	// 若已启用进程内 SCN 证明缓存，则用缓存包装器替换直连 reader。
	if config.unreadSamples != nil {
		reader = config.unreadSamples
	}
	sample, err := authorizedUnreadSample(r.Context(), reader, claims.UserID, config.unreadPolicy)
	// 查看者不存在或非活跃状态时 viewer CTE 无行返回，映射为 403。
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
