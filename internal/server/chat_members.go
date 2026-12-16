// 文件职责：提供群组聊天成员名册及在线状态查询（GET /api/v2/chat/groups/{group_id}/members）。
// 核心流程：鉴权 -> 单条 SQL 联合校验观察者成员资格、读取活跃/禁言成员资料、计算 90 秒在线态及隐私隐藏 ->
// 按角色权重与入群时间排序并规范化头像 URL 后返回。
// 关键不变量：当目标成员关闭 show_online_status 时，online_status 固定为 "hidden" 且必须屏蔽 last_seen_at。
package server

import (
	"context"
	"database/sql"
	"errors"
	"net/http"
	"strings"

	"github.com/Cthaat/NekoTribe/backend-go/internal/auth"
)

// chatMember 表示群聊成员列表中单个成员的展示资料与在线状态。
type chatMember struct {
	ID           int64   `json:"user_id"`
	Username     string  `json:"username"`
	DisplayName  string  `json:"display_name"`
	AvatarURL    *string `json:"avatar_url"`
	Role         string  `json:"role"`
	Status       string  `json:"status"`
	OnlineStatus string  `json:"online_status"`
	LastSeenAt   *string `json:"last_seen_at"`
}

// chatMemberStore 定义群聊成员列表查询的仓储接口。
type chatMemberStore interface {
	ListChatMembers(context.Context, int64, int64, StorageURLPolicy) ([]chatMember, error)
}

// chatMemberListSQL 以 viewer 的合法成员行作为驱动表：
// 若 viewer 非该活跃群成员则整条查询返回 0 行（据此映射为 403）；
// 成员在线态根据 n_user_settings.show_online_status 与近 90 秒内活跃未撤销会话判定，并按角色优先级排序。
const chatMemberListSQL = `SELECT gm.user_id,gm.username,COALESCE(gm.nickname,gm.display_name,gm.username) AS display_name,
gm.avatar_url,gm.role,gm.status,
CASE WHEN NVL(us.show_online_status,1)=0 THEN 'hidden'
 WHEN EXISTS (SELECT 1 FROM n_auth_sessions s WHERE s.user_id=gm.user_id
 AND s.revoked_at IS NULL AND s.last_accessed_at>=CURRENT_TIMESTAMP-NUMTODSINTERVAL(90,'SECOND')) THEN 'online'
 ELSE 'offline' END AS online_status,
CASE WHEN NVL(us.show_online_status,1)=0 THEN NULL ELSE
 (SELECT MAX(s.last_accessed_at) FROM n_auth_sessions s WHERE s.user_id=gm.user_id AND s.revoked_at IS NULL)
 END AS last_seen_at
FROM n_group_members viewer
JOIN n_groups g ON g.group_id=viewer.group_id AND g.is_active=1 AND g.is_deleted=0
LEFT JOIN v_group_member_details gm ON gm.group_id=g.group_id AND gm.status IN ('active','muted')
LEFT JOIN n_user_settings us ON us.user_id=gm.user_id
WHERE viewer.group_id=:group_id AND viewer.user_id=:user_id AND viewer.status IN ('active','muted')
ORDER BY CASE gm.role WHEN 'owner' THEN 1 WHEN 'admin' THEN 2 WHEN 'moderator' THEN 3 ELSE 4 END,
gm.joined_at ASC,gm.user_id ASC`

// ListChatMembers 查询群组内活跃/禁言成员及其在线状态，并对头像 URL 应用存储策略规范化。
// 若观察者无访问权限（查询未命中任何驱动行），返回 errChatGroupForbidden。
func (s OracleSessions) ListChatMembers(ctx context.Context, user, group int64, storage StorageURLPolicy) ([]chatMember, error) {
	rows, err := s.DB.QueryContext(ctx, chatMemberListSQL, sql.Named("group_id", group), sql.Named("user_id", user))
	if err != nil {
		return nil, errSessionStore
	}
	defer rows.Close()
	items := []chatMember{}
	found := false
	for rows.Next() {
		found = true
		var id sql.NullInt64
		var username, display, avatar, role, status, online sql.NullString
		var seen sql.NullTime
		if err := rows.Scan(&id, &username, &display, &avatar, &role, &status, &online, &seen); err != nil {
			return nil, errSessionStore
		}
		// 驱动表命中但 LEFT JOIN 视图无匹配行时跳过空成员记录，同时保留 found=true 表示观察者有权访问。
		if !id.Valid {
			continue
		}
		item := chatMember{ID: id.Int64, Username: username.String, DisplayName: display.String,
			Role: role.String, Status: status.String, OnlineStatus: "offline"}
		switch online.String {
		case "online", "hidden":
			item.OnlineStatus = online.String
		}
		// 遵循隐私设置：隐藏在线状态时绝不暴露最后活跃时间。
		if item.OnlineStatus != "hidden" {
			item.LastSeenAt = profileDate(seen)
		}
		if avatar.String != "" {
			url, err := normalizeAvatarURL(storage, avatar.String)
			if err != nil {
				return nil, errSessionStore
			}
			item.AvatarURL = &url
		}
		items = append(items, item)
	}
	if rows.Err() != nil {
		return nil, errSessionStore
	}
	if !found {
		return nil, errChatGroupForbidden
	}
	return items, nil
}

// chatMembersRoute 处理 GET /api/v2/chat/groups/{group_id}/members 请求。
func chatMembersRoute(w http.ResponseWriter, r *http.Request, codec *auth.TokenManager, repository SessionRepository, storage StorageURLPolicy) bool {
	path, ok := strings.CutPrefix(r.URL.EscapedPath(), "/api/v2/chat/groups/")
	id, matched := strings.CutSuffix(path, "/members")
	if r.Method != http.MethodGet || !ok || !matched || id == "" || strings.Contains(id, "/") {
		return false
	}
	user, group, valid := interactionIdentity(w, r, codec, repository, id)
	if !valid {
		return true
	}
	store, ok := repository.(chatMemberStore)
	if !ok {
		respond(w, 500, 50001, "服务器内部错误", nil)
		return true
	}
	items, err := store.ListChatMembers(r.Context(), user, group, storage)
	switch {
	case errors.Is(err, errChatGroupForbidden):
		respond(w, 403, 40301, "无权访问该群组聊天", nil)
	case err != nil:
		respond(w, 500, 50001, "服务器内部错误", nil)
	default:
		if items == nil {
			items = []chatMember{}
		}
		respond(w, 200, 200, "success", items)
	}
	return true
}
