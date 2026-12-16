// 本文件实现群组成员管理写接口：入群审批（通过/拒绝）、移除成员、调整角色以及禁言/解除禁言。
// 事务内严格校验群组活跃状态、操作者职级门槛及“仅允许操作低于自身职级的非群主/非封禁成员”的层级不变量，
// 每次真实变更均同步落盘审计日志并在提交后触发目标用户的未读状态刷新。
package server

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"net/url"
	"strconv"
	"strings"

	"github.com/Cthaat/NekoTribe/backend-go/internal/auth"
)

// groupAdmissionAction 标识群组成员管理写动作类型，同时作为审计日志的 action 字段值。
type groupAdmissionAction string

const (
	groupApprove groupAdmissionAction = "approve_member"
	groupReject  groupAdmissionAction = "reject_member"
	groupRemove  groupAdmissionAction = "remove_member"
	groupRole    groupAdmissionAction = "change_role"
	groupMute    groupAdmissionAction = "mute_member"
	groupUnmute  groupAdmissionAction = "unmute_member"
)

// groupMemberChange 封装一次成员管理请求的具体动作及可选目标角色、禁言时长（小时）与原因。
type groupMemberChange struct {
	action groupAdmissionAction
	role   string
	hours  int
	reason string
}

// groupAdmissionStore 定义群组成员管理写操作的仓储契约；禁言动作成功时返回 UTC 禁言截止时间字符串。
type groupAdmissionStore interface {
	ManageGroupMember(context.Context, int64, int64, int64, groupMemberChange) (string, error)
}

// approval 判断当前动作是否属于待审批入群申请处理（通过或拒绝，路径目标 ID 为 member_id 而非 user_id）。
func (a groupAdmissionAction) approval() bool { return a == groupApprove || a == groupReject }

// permission 返回当前动作对应的中文越权拒绝提示文案。
func (a groupAdmissionAction) permission() string {
	switch a {
	case groupRole:
		return "无权修改角色"
	case groupMute:
		return "无权禁言成员"
	case groupUnmute:
		return "无权解除禁言"
	case groupRemove:
		return "无权移除成员"
	default:
		return "无权审批成员"
	}
}

// 群组成员审批、角色调整、禁言/解禁、禁言截止时间回读及审计日志写入 SQL。
const groupApprovalTargetSQL = `SELECT user_id,role,status FROM n_group_members WHERE group_id=:group_id AND member_id=:member_id FOR UPDATE`
const groupApproveSQL = `UPDATE n_group_members SET status='active' WHERE group_id=:group_id AND member_id=:member_id AND status='pending' AND role='member'`
const groupRejectSQL = `DELETE FROM n_group_members WHERE group_id=:group_id AND member_id=:member_id AND status='pending' AND role='member'`
const groupAdmissionAuditSQL = `INSERT INTO n_group_audit_logs (group_id,actor_id,target_user_id,action,details) VALUES (:group_id,:actor_id,:target_user_id,:action,:details)`
const groupMemberRoleSQL = `UPDATE n_group_members SET role=:role WHERE group_id=:group_id AND user_id=:user_id AND status IN ('active','muted') AND role<>'owner'`
const groupMuteSQL = `UPDATE n_group_members SET status='muted',mute_until=SYSTIMESTAMP+NUMTODSINTERVAL(:hours,'HOUR'),ban_reason=:reason WHERE group_id=:group_id AND user_id=:user_id AND status IN ('active','muted') AND role<>'owner'`
const groupUnmuteSQL = `UPDATE n_group_members SET status='active',mute_until=NULL,ban_reason=NULL WHERE group_id=:group_id AND user_id=:user_id AND status='muted' AND role<>'owner'`
const groupMuteUntilSQL = `SELECT TO_CHAR(SYS_EXTRACT_UTC(FROM_TZ(mute_until,TO_CHAR(SYSTIMESTAMP,'TZH:TZM'))),'YYYY-MM-DD"T"HH24:MI:SS.FF3"Z"') AS mute_until FROM n_group_members WHERE group_id=:group_id AND user_id=:user_id`

// groupMemberRank 将群角色映射为递增权限等级（owner=4 > admin=3 > moderator=2 > member=1），未知角色返回 0。
func groupMemberRank(role string) int {
	switch role {
	case "owner":
		return 4
	case "admin":
		return 3
	case "moderator":
		return 2
	case "member":
		return 1
	default:
		return 0
	}
}

// ManageGroupMember 在单事务内执行成员审批、移除、改角色或禁言/解禁：
// 校验群组活跃、操作者职级门槛（改角色需 admin+，其余需 moderator+）以及目标成员的层级与状态限制，落盘后写审计并刷新目标未读。
func (s OracleSessions) ManageGroupMember(ctx context.Context, viewer, group, target int64, change groupMemberChange) (string, error) {
	action := change.action
	tx, err := s.DB.BeginTx(ctx, nil)
	if err != nil {
		return "", errSessionStore
	}
	defer tx.Rollback()
	gb := sql.Named("group_id", group)
	var owner, approval, active, deleted int64
	var privacy string
	err = tx.QueryRowContext(ctx, membershipGroupSQL, gb).Scan(&owner, &privacy, &approval, &active, &deleted)
	if errors.Is(err, sql.ErrNoRows) || err == nil && (active != 1 || deleted != 0) {
		return "", &groupMembershipFailure{404, "群组不存在"}
	}
	if err != nil {
		return "", errSessionStore
	}

	// 角色变更要求至少为 admin(3)，其余审批、移除与禁言类操作要求至少为 moderator(2) 且处于 active 状态。
	permission := action.permission()
	minimum := 2
	if action == groupRole {
		minimum = 3
	}
	var actorRole, actorStatus string
	err = tx.QueryRowContext(ctx, membershipReadSQL, gb, sql.Named("user_id", viewer)).Scan(&actorRole, &actorStatus)
	rank := groupMemberRank(actorRole)
	if errors.Is(err, sql.ErrNoRows) || err == nil && (actorStatus != "active" || rank < minimum) {
		return "", &groupMembershipFailure{422, permission}
	}
	if err != nil {
		return "", errSessionStore
	}

	// 审批接口按 member_id 加行锁定位申请记录，其余成员管理接口按 user_id 定位成员。
	userID := target
	var role, status string
	var query string
	var targetBind sql.NamedArg
	if !action.approval() {
		targetBind = sql.Named("user_id", target)
		err = tx.QueryRowContext(ctx, membershipReadSQL, gb, targetBind).Scan(&role, &status)
		query = membershipDeleteSQL
	} else {
		targetBind = sql.Named("member_id", target)
		err = tx.QueryRowContext(ctx, groupApprovalTargetSQL, gb, targetBind).Scan(&userID, &role, &status)
		query = groupRejectSQL
		if action == groupApprove {
			query = groupApproveSQL
		}
	}
	if errors.Is(err, sql.ErrNoRows) {
		return "", &groupMembershipFailure{404, "成员不存在"}
	}
	if err != nil {
		return "", errSessionStore
	}
	// 禁止对群主、操作者本人、已被封禁成员或职级不低于自己的成员执行管理操作，防止越权与提权。
	targetRank := groupMemberRank(role)
	if userID == owner || userID == viewer || targetRank == 0 || targetRank >= rank || status == "banned" {
		return "", &groupMembershipFailure{422, permission}
	}
	if action.approval() && (role != "member" || status != "pending") {
		return "", &groupMembershipFailure{422, "只能处理待审批的普通成员"}
	}
	binds := []any{gb, targetBind}
	var details any
	switch action {
	case groupRole, groupMute, groupUnmute:
		if status != "active" && status != "muted" {
			return "", &groupMembershipFailure{422, permission}
		}
		if action == groupRole {
			// 新角色必须严格低于操作者自身职级；若目标已是该角色则直接幂等成功返回，不写冗余审计。
			newRank := groupMemberRank(change.role)
			if newRank < 1 || newRank >= rank {
				return "", &groupMembershipFailure{422, permission}
			}
			if change.role == role {
				return "", nil
			}
			query = groupMemberRoleSQL
			binds = append(binds, sql.Named("role", change.role))
			data, _ := json.Marshal(map[string]string{"old_role": role, "new_role": change.role})
			details = string(data)
		} else if action == groupMute {
			query = groupMuteSQL
			binds = append(binds, sql.Named("hours", change.hours), sql.Named("reason", change.reason))
			data, _ := json.Marshal(map[string]any{"duration_hours": change.hours, "reason": change.reason})
			details = string(data)
		} else {
			// 成员本就未被禁言时幂等返回，不重复修改状态或写审计日志。
			if status == "active" {
				return "", nil
			}
			query = groupUnmuteSQL
		}
	}
	if err := writeOneChatRow(ctx, tx, query, binds...); err != nil {
		return "", errSessionStore
	}
	expiry := ""
	if action == groupMute {
		if tx.QueryRowContext(ctx, groupMuteUntilSQL, gb, targetBind).Scan(&expiry) != nil || expiry == "" {
			return "", errSessionStore
		}
	}
	if writeOneChatRow(ctx, tx, groupAdmissionAuditSQL, gb, sql.Named("actor_id", viewer),
		sql.Named("target_user_id", userID), sql.Named("action", string(action)), sql.Named("details", details)) != nil ||
		tx.Commit() != nil {
		return "", errSessionStore
	}
	unreadCommitted(ctx, userID)
	return expiry, nil
}

// groupAdmissionRoute 接管成员审批、移除、角色变更（兼容 /role 与 /roles）及禁言/解禁五类管理端点。
func groupAdmissionRoute(w http.ResponseWriter, r *http.Request, codec *auth.TokenManager, repo SessionRepository) bool {
	path, matched := strings.CutPrefix(r.URL.EscapedPath(), "/api/v2/groups/")
	parts := strings.Split(path, "/")
	approve := r.Method == http.MethodPut && len(parts) == 4 && parts[3] == "approval-status"
	remove := r.Method == http.MethodDelete && len(parts) == 3
	role := r.Method == http.MethodPatch && len(parts) == 4 && (parts[3] == "role" || parts[3] == "roles")
	mute := r.Method == http.MethodPut && len(parts) == 4 && parts[3] == "mute-status"
	unmute := r.Method == http.MethodDelete && len(parts) == 4 && parts[3] == "mute-status"
	if !matched || (!approve && !remove && !role && !mute && !unmute) || parts[1] != "members" {
		return false
	}
	viewer, group, authenticated := interactionIdentity(w, r, codec, repo, parts[0])
	if !authenticated {
		return true
	}
	decoded, err := url.PathUnescape(parts[2])
	target, parseErr := strconv.ParseInt(decoded, 10, 64)
	if err != nil || parseErr != nil || !publicID.MatchString(decoded) || target > maxSocketID {
		respond(w, 400, 40001, "成员 ID 参数错误", nil)
		return true
	}
	change := groupMemberChange{action: groupRemove}
	if unmute {
		change.action = groupUnmute
	}
	if role || mute {
		raw, err := io.ReadAll(io.LimitReader(r.Body, (1<<20)+1))
		var fields map[string]json.RawMessage
		if err != nil || len(raw) > 1<<20 || json.Unmarshal(raw, &fields) != nil || fields == nil {
			respond(w, 400, 40001, "请求体必须是 JSON 对象", nil)
			return true
		}
		if role {
			change.action = groupRole
			if json.Unmarshal(fields["role"], &change.role) != nil || groupMemberRank(change.role) < 1 || change.role == "owner" {
				respond(w, 400, 40001, "role 参数错误", nil)
				return true
			}
		} else {
			change.action = groupMute
			change.hours = 24
			if value, exists := fields["duration_hours"]; exists {
				var hours *float64
				if json.Unmarshal(value, &hours) != nil || hours == nil || *hours < 1 || *hours > 8760 || float64(int(*hours)) != *hours {
					respond(w, 400, 40001, "duration_hours 参数错误", nil)
					return true
				}
				change.hours = int(*hours)
			}
			if value, exists := fields["reason"]; exists {
				if json.Unmarshal(value, &change.reason) != nil || len(change.reason) > 200 {
					respond(w, 400, 40001, "reason 参数错误", nil)
					return true
				}
			}
		}
	}
	if approve {
		raw, err := io.ReadAll(io.LimitReader(r.Body, (1<<20)+1))
		var approved *bool
		var fields map[string]json.RawMessage
		if err != nil || len(raw) > 1<<20 || json.Unmarshal(raw, &fields) != nil ||
			json.Unmarshal(fields["approved"], &approved) != nil || approved == nil {
			respond(w, 400, 40001, "approved 参数错误", nil)
			return true
		}
		change.action = groupReject
		if *approved {
			change.action = groupApprove
		}
	}
	store, ok := repo.(groupAdmissionStore)
	if !ok {
		respond(w, 500, 50001, "服务器内部错误", nil)
		return true
	}
	expiry, err := store.ManageGroupMember(r.Context(), viewer, group, target, change)
	action := change.action
	var failure *groupMembershipFailure
	switch {
	case errors.As(err, &failure):
		respond(w, failure.status, failure.status*100+1, failure.message, nil)
	case err != nil:
		respond(w, 500, 50001, "服务器内部错误", nil)
	case action == groupRemove:
		respond(w, 200, 200, "member removed", nil)
	case action == groupRole:
		respond(w, 200, 200, "role updated", map[string]any{"user_id": target, "role": change.role})
	case action == groupMute:
		respond(w, 200, 200, "member muted", map[string]any{"user_id": target, "status": "muted", "mute_until": expiry})
	case action == groupUnmute:
		respond(w, 200, 200, "member unmuted", map[string]any{"user_id": target, "status": "active"})
	case action == groupApprove:
		respond(w, 200, 200, "member approved", map[string]any{"member_id": target, "status": "active"})
	default:
		respond(w, 200, 200, "member rejected", map[string]any{"member_id": target, "status": "rejected"})
	}
	return true
}
