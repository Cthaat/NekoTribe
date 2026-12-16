// 群组成员列表查询接口（GET /api/v2/groups/{id}/members）的路由处理与 Oracle 分页查询实现。
// 核心流程：鉴权并校验角色/状态筛选参数 -> 在单条 CTE 查询中同步判定查看者权限级别与成员分页 -> 逐条补全用户公开资料并归一化头像链接。
// 关键不变量：查看者被封禁或非成员访问非公开群返回 403；普通成员仅可见 active/muted 成员且不可见他人禁言截止时间，管理员及以上可见全部状态及禁言时间。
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

// groupMember 表示群组成员列表响应中的单条成员视图。
type groupMember struct {
	MemberID  int64      `json:"member_id"`
	User      PublicUser `json:"user"`
	Role      string     `json:"role"`
	RoleDesc  string     `json:"role_desc"`
	Status    string     `json:"status"`
	Nickname  *string    `json:"nickname"`
	MuteUntil *string    `json:"mute_until"`
	JoinedAt  string     `json:"joined_at"`
}

// groupMemberRequest 封装成员列表查询的分页区间及可选的角色、状态过滤条件。
type groupMemberRequest struct {
	page         SessionPage
	role, status string
}

// groupMemberStore 定义群组成员列表的持久化查询接口。
type groupMemberStore interface {
	ListGroupMembers(context.Context, int64, int64, groupMemberRequest, StorageURLPolicy) ([]groupMember, int64, error)
}

var (
	// errGroupMemberListForbidden 表示当前用户无权查看目标群组的成员列表。
	errGroupMemberListForbidden  = errors.New("group member list forbidden")
	// errGroupMemberProfileMissing 表示成员记录对应的公开用户资料不存在或已失效。
	errGroupMemberProfileMissing = errors.New("group member profile missing")
)

// groupMemberListSQL 通过 CTE 合并权限判定、成员筛选、角色排序和分页：
// - access_level: 0=无权限（被封禁或非公开群非成员），1=普通可见，2=管理员级别（owner/admin/moderator 且 active）。
// - 外层采用 LEFT JOIN eligible，使群存在但当前页为空时仍返回 1 行元数据，用于区分“群不存在”“无权限”与“空页”。
const groupMemberListSQL = `SELECT access_level,total,member_id,user_id,role,role_desc,status,nickname,joined_at,mute_until
FROM (
WITH group_scope AS (
  SELECT g.group_id, CASE
    WHEN viewer.status='banned' THEN 0
    WHEN viewer.status='active' AND viewer.role IN ('owner','admin','moderator') THEN 2
    WHEN g.privacy='public' OR viewer.status IN ('active','muted') THEN 1
    ELSE 0 END AS access_level
  FROM n_groups g
  LEFT JOIN n_group_members viewer ON viewer.group_id=g.group_id AND viewer.user_id=:viewer_id
  WHERE g.group_id=:group_id AND g.is_active=1 AND g.is_deleted=0
), eligible AS (
  SELECT m.member_id,m.user_id,m.role,m.role_desc,m.status,m.nickname,m.joined_at,
    CASE WHEN s.access_level=2 OR m.user_id=:viewer_id THEN m.mute_until END AS mute_until,
    ROW_NUMBER() OVER (ORDER BY CASE m.role WHEN 'owner' THEN 1 WHEN 'admin' THEN 2
      WHEN 'moderator' THEN 3 ELSE 4 END,m.joined_at ASC,m.member_id ASC) AS rn
  FROM group_scope s
  JOIN v_group_member_details m ON m.group_id=s.group_id
  JOIN v_user_profile_public p ON p.user_id=m.user_id AND p.is_active=1
  WHERE s.access_level>0
    AND (s.access_level=2 OR m.status IN ('active','muted'))
    AND (:role_filter IS NULL OR m.role=:role_filter)
    AND (:status_filter IS NULL OR m.status=:status_filter)
)
SELECT s.access_level,c.total,m.member_id,m.user_id,m.role,m.role_desc,m.status,m.nickname,m.joined_at,m.mute_until,m.rn
FROM group_scope s
CROSS JOIN (SELECT COUNT(*) AS total FROM eligible) c
LEFT JOIN eligible m ON m.rn BETWEEN :start_row AND :end_row
) ORDER BY rn`

// ListGroupMembers 查询指定群组在查看者权限范围内的分页成员列表，并填充公开资料与规范化头像 URL。
func (s OracleSessions) ListGroupMembers(ctx context.Context, viewer, group int64, request groupMemberRequest, storage StorageURLPolicy) ([]groupMember, int64, error) {
	rows, err := s.DB.QueryContext(ctx, groupMemberListSQL,
		sql.Named("viewer_id", viewer), sql.Named("group_id", group),
		sql.Named("role_filter", request.role), sql.Named("status_filter", request.status),
		sql.Named("start_row", request.page.Start), sql.Named("end_row", request.page.End))
	if err != nil {
		return nil, 0, errSessionStore
	}
	defer rows.Close()

	items := []groupMember{}
	var total int64
	found := false
	for rows.Next() {
		found = true
		var level int
		var memberID, userID sql.NullInt64
		var role, desc, status, nickname sql.NullString
		var joined, muteUntil sql.NullTime
		if err := rows.Scan(&level, &total, &memberID, &userID, &role, &desc, &status, &nickname, &joined, &muteUntil); err != nil {
			return nil, 0, errSessionStore
		}
		// access_level 为 0 表示群组存在但查看者无访问权限（如被封禁或非公开群非成员）。
		if level == 0 {
			return nil, 0, errGroupMemberListForbidden
		}
		// LEFT JOIN 在当前页超出范围或筛选无匹配时产生 member_id 为 NULL 的占位行，跳过即可。
		if !memberID.Valid {
			continue
		}
		item := groupMember{MemberID: memberID.Int64, User: PublicUser{UserID: userID.Int64}, Role: role.String,
			RoleDesc: desc.String, Status: status.String, MuteUntil: profileDate(muteUntil)}
		if nickname.Valid && nickname.String != "" {
			item.Nickname = &nickname.String
		}
		if date := profileDate(joined); date != nil {
			item.JoinedAt = *date
		}
		items = append(items, item)
	}
	if rows.Err() != nil {
		return nil, 0, errSessionStore
	}
	// 无任何返回行意味着 group_scope 未命中，即群组不存在或已删除/停用。
	if !found {
		return nil, 0, errGroupDetailMissing
	}
	// 提前关闭游标释放数据库资源，再执行逐成员资料查询。
	if err := rows.Close(); err != nil {
		return nil, 0, errSessionStore
	}

	// 按查看者视角逐条水合用户公开资料（含关注/拉黑关系），并将头像路径归一化为对外 URL。
	for i := range items {
		profile, exists, err := s.PublicProfile(ctx, viewer, items[i].User.UserID)
		if err != nil {
			return nil, 0, err
		}
		if !exists {
			return nil, 0, errGroupMemberProfileMissing
		}
		profile.AvatarURL, err = normalizeAvatarURL(storage, profile.AvatarURL)
		if err != nil {
			return nil, 0, errSessionStore
		}
		items[i].User = profile
	}
	return items, total, nil
}

// groupMemberListRoute 处理 GET /api/v2/groups/{id}/members 请求，返回是否命中该路由。
func groupMemberListRoute(w http.ResponseWriter, r *http.Request, codec *auth.TokenManager, repository SessionRepository, storage StorageURLPolicy) bool {
	path, prefixed := strings.CutPrefix(r.URL.EscapedPath(), "/api/v2/groups/")
	id, matched := strings.CutSuffix(path, "/members")
	if r.Method != http.MethodGet || !prefixed || !matched || id == "" || strings.Contains(id, "/") {
		return false
	}
	// 校验登录态并解析路径中的群组 ID，失败时由 interactionIdentity 直接写回错误响应。
	viewer, group, valid := interactionIdentity(w, r, codec, repository, id)
	if !valid {
		return true
	}

	// 解析分页与过滤参数，拒绝重复传参或超出枚举白名单的 role/status 值。
	values := parseSessionQuery(r.URL.RawQuery)
	request := groupMemberRequest{page: sessionPagination(values), role: values.Get("role"), status: values.Get("status")}
	if len(values["role"]) > 1 || !validMemberFilter(request.role, "owner", "admin", "moderator", "member") {
		respond(w, 400, 40001, "role 参数错误", nil)
		return true
	}
	if len(values["status"]) > 1 || !validMemberFilter(request.status, "pending", "active", "muted", "banned") {
		respond(w, 400, 40001, "status 参数错误", nil)
		return true
	}
	store, ok := repository.(groupMemberStore)
	if !ok {
		respond(w, 500, 50001, "服务器内部错误", nil)
		return true
	}
	items, total, err := store.ListGroupMembers(r.Context(), viewer, group, request, storage)
	switch {
	case errors.Is(err, errGroupDetailMissing):
		respond(w, 404, 40401, "群组不存在", nil)
	case errors.Is(err, errGroupMemberListForbidden):
		respond(w, 403, 40301, "无权查看群组成员", nil)
	case errors.Is(err, errGroupMemberProfileMissing):
		respond(w, 404, 40401, "用户不存在", nil)
	case err != nil:
		respond(w, 500, 50001, "服务器内部错误", nil)
	default:
		// 保证序列化输出空数组而非 JSON null。
		if items == nil {
			items = []groupMember{}
		}
		page := request.page
		meta := map[string]any{"page": page.Page, "page_size": page.PageSize, "total": total, "has_next": page.End < float64(total)}
		w.Header().Set("Content-Type", "application/json; charset=utf-8")
		_ = json.NewEncoder(w).Encode(map[string]any{"code": 200, "message": "success", "data": items, "meta": meta})
	}
	return true
}

// validMemberFilter 校验可选过滤值是否为空或属于允许的枚举集合。
func validMemberFilter(value string, choices ...string) bool {
	if value == "" {
		return true
	}
	for _, choice := range choices {
		if choice == value {
			return true
		}
	}
	return false
}
