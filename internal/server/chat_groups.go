// 文件职责：提供当前登录用户已加入的群组聊天列表查询（GET /api/v2/chat/groups）。
// 核心流程：鉴权 -> 在只读快照事务中检测话题列状态 -> 统计各群组可见频道数与未读消息汇总 ->
// 按成员数/创建时间/ID 分页返回群组与成员身份信息。
// 上下游交互：复用 chat_thread_legacy.go/chat_thread_viewer.go 过滤不可见话题消息，确保群未读数与频道内口径一致。
package server

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"net/http"
	"strings"

	"github.com/Cthaat/NekoTribe/backend-go/internal/auth"
)

// chatGroup 表示聊天侧边栏展示的单个群组条目，聚合可见频道总数、未读总数及当前成员关系。
type chatGroup struct {
	ID           int64               `json:"group_id"`
	Name         string              `json:"name"`
	AvatarURL    *string             `json:"avatar_url"`
	MemberCount  int64               `json:"member_count"`
	ChannelCount int64               `json:"channel_count"`
	UnreadCount  int64               `json:"unread_count"`
	Membership   chatGroupMembership `json:"membership"`
}

// chatGroupMembership 描述当前用户在群组中的角色、发言状态（active/muted）、入群时间与管理权限。
type chatGroupMembership struct {
	IsMember  bool    `json:"is_member"`
	Role      string  `json:"role"`
	Status    string  `json:"status"`
	JoinedAt  *string `json:"joined_at"`
	CanManage bool    `json:"can_manage"`
}

// chatGroupListStore 定义用户聊天群组分页查询的仓储接口。
type chatGroupListStore interface {
	ListChatGroups(context.Context, int64, SessionPage) ([]chatGroup, int64, error)
}

// chatGroupMembershipFrom 筛选用户已加入（active/muted）且处于正常活跃状态的未删除群组。
const chatGroupMembershipFrom = ` FROM n_group_members gm JOIN n_groups g ON g.group_id=gm.group_id
WHERE gm.user_id=:user_id AND gm.status IN ('active','muted') AND g.is_active=1 AND g.is_deleted=0`

// visibleChatGroupChannel 定义群内对当前成员可见的频道约束：非私密频道，或成员具备管理角色。
const visibleChatGroupChannel = `c.group_id=r.group_id AND c.is_deleted=0
AND (c.is_private=0 OR r.role IN ('owner','admin','moderator'))`

// chatGroupListSQL 使用 ranked CTE 完成排序与分页，并通过 (SELECT COUNT(*) ...) LEFT JOIN ranked
// 在单条查询内同时返回总条数 total（即使当前页越界无数据行也能读回准确 total）。
const chatGroupListSQL = `WITH ranked AS (
 SELECT g.group_id,g.name,g.avatar_url,g.member_count,gm.role,gm.status,gm.joined_at,
 ROW_NUMBER() OVER (ORDER BY g.member_count DESC,g.created_at DESC,g.group_id DESC) AS rn` +
	chatGroupMembershipFrom + `
)
SELECT r.group_id,r.name,r.avatar_url,r.member_count,r.role,r.status,r.joined_at,
 CASE WHEN r.role IN ('owner','admin','moderator') THEN 1 ELSE 0 END AS can_manage,
 (SELECT COUNT(*) FROM n_chat_channels c WHERE ` + visibleChatGroupChannel + `) AS channel_count,
 (SELECT COUNT(*) FROM n_chat_messages m JOIN n_chat_channels c ON c.channel_id=m.channel_id
  LEFT JOIN n_chat_channel_reads cr ON cr.channel_id=c.channel_id AND cr.user_id=:user_id
  WHERE ` + visibleChatGroupChannel + ` AND m.is_deleted=0 AND m.message_id>NVL(cr.last_read_message_id,0)) AS unread_count,
 t.total
FROM (SELECT COUNT(*) AS total FROM ranked) t
LEFT JOIN ranked r ON r.rn BETWEEN :start_row AND :end_row
ORDER BY r.rn`

// ListChatGroups 在只读事务中查询用户的聊天群组分页列表及总数。
// 若数据库已启用话题列，则对未读消息子查询注入观察者可见性守卫，避免把不可见话题回复计入未读红点。
func (s OracleSessions) ListChatGroups(ctx context.Context, viewer int64, page SessionPage) ([]chatGroup, int64, error) {
	tx, err := s.DB.BeginTx(ctx, &sql.TxOptions{ReadOnly: true})
	if err != nil {
		return nil, 0, errSessionStore
	}
	defer tx.Rollback()
	threaded, err := chatThreadColumn(ctx, tx)
	if err != nil {
		return nil, 0, err
	}
	view := threadViewer(ctx, viewer)
	query := chatGroupListSQL
	if threaded {
		query = strings.Replace(query, "m.is_deleted=0", "m.is_deleted=0"+view.guard("m"), 1)
	}
	user := sql.Named("user_id", viewer)
	var total int64
	rows, err := tx.QueryContext(ctx, query, view.binds(query, user, sql.Named("start_row", page.Start), sql.Named("end_row", page.End))...)
	if err != nil {
		return nil, 0, errSessionStore
	}
	defer rows.Close()
	items := make([]chatGroup, 0)
	for rows.Next() {
		var item chatGroup
		var id, memberCount sql.NullInt64
		var avatar, name, role, status sql.NullString
		var joined sql.NullTime
		var canManage int64
		member := &item.Membership
		if err := rows.Scan(&id, &name, &avatar, &memberCount, &role, &status,
			&joined, &canManage, &item.ChannelCount, &item.UnreadCount, &total); err != nil {
			return nil, 0, errSessionStore
		}
		// LEFT JOIN 越界页仅返回 1 条 group_id 为 NULL 的哨兵行以携带 total，跳过不加入结果切片。
		if !id.Valid {
			continue
		}
		if !name.Valid || !memberCount.Valid || !role.Valid || !status.Valid {
			return nil, 0, errSessionStore
		}
		item.ID, item.Name, item.MemberCount = id.Int64, name.String, memberCount.Int64
		member.Role, member.Status = role.String, status.String
		if avatar.String != "" {
			item.AvatarURL = &avatar.String
		}
		member.IsMember, member.CanManage, member.JoinedAt = true, canManage == 1, profileDate(joined)
		items = append(items, item)
	}
	if rows.Err() != nil {
		return nil, 0, errSessionStore
	}
	return items, total, nil
}

// chatGroupsRoute 处理 GET /api/v2/chat/groups，返回分页群组列表及 meta 分页元信息。
func chatGroupsRoute(w http.ResponseWriter, r *http.Request, codec *auth.TokenManager, repository SessionRepository) bool {
	if r.Method != http.MethodGet || r.URL.EscapedPath() != "/api/v2/chat/groups" {
		return false
	}
	user, ok := interactionActor(w, r, codec, repository)
	if !ok {
		return true
	}
	store, ok := repository.(chatGroupListStore)
	if !ok {
		respond(w, 500, 50001, "服务器内部错误", nil)
		return true
	}
	page := sessionPagination(parseSessionQuery(r.URL.RawQuery))
	items, total, err := store.ListChatGroups(r.Context(), user, page)
	if errors.Is(err, errChatThreadUnavailable) {
		respond(w, 503, 50301, "聊天暂不可用", nil)
		return true
	}
	if err != nil {
		respond(w, 500, 50001, "服务器内部错误", nil)
		return true
	}
	if items == nil {
		items = []chatGroup{}
	}
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	_ = json.NewEncoder(w).Encode(map[string]any{
		"code": 200, "message": "success", "data": items,
		"meta": map[string]any{"page": page.Page, "page_size": page.PageSize, "total": total, "has_next": page.End < float64(total)},
	})
	return true
}
