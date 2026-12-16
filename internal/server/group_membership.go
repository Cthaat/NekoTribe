// 当前用户加入/退出群组接口（POST/DELETE /api/v2/groups/{id}/members/current）的路由与 Oracle 事务实现。
// 核心流程：鉴权与可选邀请码解析 -> 事务内依次对群组行与当前成员行加 FOR UPDATE 锁 -> 校验角色/封禁/隐私策略与邀请码核销 -> 原子写入或删除成员并同步未读状态。
// 关键不变量：群主与被封禁成员禁止主动退群；私密（secret）群必须凭有效邀请码加入；邀请码核销以带条件 UPDATE 保证并发不超用。
package server

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strings"

	"github.com/Cthaat/NekoTribe/backend-go/internal/auth"
	"golang.org/x/text/cases"
	"golang.org/x/text/language"
)

// groupMembershipChange 定义当前用户加群/退群的持久化操作接口。
type groupMembershipChange interface {
	ChangeGroupMembership(context.Context, int64, int64, bool, string) (*groupMembershipResult, error)
}

// groupMembershipResult 表示加群成功后返回给前端的新建成员摘要。
type groupMembershipResult struct {
	MemberID int64  `json:"member_id"`
	GroupID  int64  `json:"group_id"`
	UserID   int64  `json:"user_id"`
	Role     string `json:"role"`
	Status   string `json:"status"`
}

// groupMembershipFailure 表示可映射为明确 HTTP 状态码与业务提示的群组业务错误，在群组各子模块中复用。
type groupMembershipFailure struct {
	status  int
	message string
}

// Error 返回面向业务响应的错误文案。
func (e *groupMembershipFailure) Error() string { return e.message }

// 以下 SQL 语句用于群组成员变更事务：先锁定群组及成员行，再按需校验并核销邀请码，最后执行插入或删除。
const membershipGroupSQL = `SELECT owner_id, privacy, join_approval, is_active, is_deleted FROM n_groups WHERE group_id=:group_id FOR UPDATE`
const membershipReadSQL = `SELECT role,status FROM n_group_members WHERE group_id=:group_id AND user_id=:user_id FOR UPDATE`
const membershipInviteSQL = `SELECT invite_id,inviter_id FROM n_group_invites WHERE group_id=:group_id AND invite_code=:invite_code
AND status='pending' AND (invitee_id IS NULL OR invitee_id=:user_id)
AND (max_uses IS NULL OR used_count<max_uses) AND (expires_at IS NULL OR expires_at>=SYSTIMESTAMP)`
const membershipConsumeSQL = `UPDATE n_group_invites SET used_count=used_count+1,
status=CASE WHEN max_uses IS NOT NULL AND used_count+1>=max_uses THEN 'accepted' ELSE status END,
responded_at=CASE WHEN max_uses IS NOT NULL AND used_count+1>=max_uses THEN SYSTIMESTAMP ELSE responded_at END
WHERE invite_id=:invite_id AND group_id=:group_id AND invite_code=:invite_code
AND status='pending' AND (invitee_id IS NULL OR invitee_id=:user_id)
AND (max_uses IS NULL OR used_count<max_uses) AND (expires_at IS NULL OR expires_at>=SYSTIMESTAMP)`
const membershipInsertSQL = `INSERT INTO n_group_members (member_id,group_id,user_id,role,status,invited_by)
VALUES (:member_id,:group_id,:user_id,'member',:status,:invited_by)`
const membershipDeleteSQL = `DELETE FROM n_group_members WHERE group_id=:group_id AND user_id=:user_id AND role<>'owner' AND status<>'banned'`

// ChangeGroupMembership 在单个 Oracle 事务内执行加群（join=true）或退群（join=false），并在提交后通知未读计数变更。
func (s OracleSessions) ChangeGroupMembership(ctx context.Context, user, group int64, join bool, invite string) (*groupMembershipResult, error) {
	tx, err := s.DB.BeginTx(ctx, nil)
	if err != nil {
		return nil, errSessionStore
	}
	defer tx.Rollback()
	gb, ub := sql.Named("group_id", group), sql.Named("user_id", user)
	var owner, approval, active, deleted int64
	var privacy string
	// 先锁住群组行，防止并发停用/转让群主导致成员状态不一致；退群允许在非活跃群上继续查成员，但加群要求群组活跃未删。
	err = tx.QueryRowContext(ctx, membershipGroupSQL, gb).Scan(&owner, &privacy, &approval, &active, &deleted)
	if errors.Is(err, sql.ErrNoRows) || err == nil && join && (active != 1 || deleted != 0) {
		message := "群组不存在"
		if !join {
			message = "成员不存在"
		}
		return nil, &groupMembershipFailure{404, message}
	}
	if err != nil {
		return nil, errSessionStore
	}
	// 读取并锁定当前用户的成员记录（如存在），用于幂等及状态机判定。
	var role, status string
	err = tx.QueryRowContext(ctx, membershipReadSQL, gb, ub).Scan(&role, &status)
	missing := errors.Is(err, sql.ErrNoRows)
	if err != nil && !missing {
		return nil, errSessionStore
	}

	if !join {
		// 退群分支：校验成员存在，且禁止群主退群或被封禁成员通过退群清除封禁记录。
		if missing {
			return nil, &groupMembershipFailure{404, "成员不存在"}
		}
		if role == "owner" || user == owner {
			return nil, &groupMembershipFailure{422, "群主不能退出群组"}
		}
		if status == "banned" {
			return nil, &groupMembershipFailure{422, "被封禁的成员不能退出群组"}
		}
		if writeOneChatRow(ctx, tx, membershipDeleteSQL, gb, ub) != nil || tx.Commit() != nil {
			return nil, errSessionStore
		}
		// 成员关系变更已提交，触发该用户群聊未读状态同步。
		unreadCommitted(ctx, user)
		return nil, nil
	}
	// 加群分支：已有任意状态记录（含 pending/banned）均不可重复加入。
	if !missing {
		return nil, &groupMembershipFailure{422, "您已经是群组成员"}
	}
	// 默认公开且免审批的群直接成为 active，否则进入 pending 等待审核。
	status = "active"
	if privacy != "public" || approval == 1 {
		status = "pending"
	}
	var invitedBy *int64
	if invite != "" {
		// 携带邀请码时先查验归属、有效期及剩余次数，再以带前置条件的 UPDATE 原子核销防并发超用。
		code := sql.Named("invite_code", invite)
		var invitation, inviter int64
		err := tx.QueryRowContext(ctx, membershipInviteSQL, gb, code, ub).Scan(&invitation, &inviter)
		if errors.Is(err, sql.ErrNoRows) {
			return nil, &groupMembershipFailure{422, "邀请码无效或已过期"}
		}
		if err != nil {
			return nil, errSessionStore
		}
		result, err := tx.ExecContext(ctx, membershipConsumeSQL, sql.Named("invite_id", invitation), gb, code, ub)
		if err != nil {
			return nil, errSessionStore
		}
		rows, err := result.RowsAffected()
		if err != nil || rows > 1 {
			return nil, errSessionStore
		}
		if rows == 0 {
			return nil, &groupMembershipFailure{422, "邀请码无效或已过期"}
		}
		// 有效邀请码直通活跃状态并记录邀请人。
		invitedBy, status = &inviter, "active"
	} else if privacy == "secret" {
		// 隐秘群组未提供邀请码时直接拒绝申请。
		return nil, &groupMembershipFailure{422, "该群组仅限邀请加入"}
	}
	// 从 Oracle 序列分配新 member_id 并校验其在 JS 安全整数范围内。
	var id int64
	if tx.QueryRowContext(ctx, "SELECT seq_group_member_id.NEXTVAL FROM dual").Scan(&id) != nil || id < 1 || id > maxSocketID {
		return nil, errSessionStore
	}
	if writeOneChatRow(ctx, tx, membershipInsertSQL, sql.Named("member_id", id), gb, ub, sql.Named("status", status), sql.Named("invited_by", invitedBy)) != nil ||
		tx.Commit() != nil {
		return nil, errSessionStore
	}
	unreadCommitted(ctx, user)
	return &groupMembershipResult{id, group, user, "member", status}, nil
}

// groupMembershipRoute 处理 POST/DELETE /api/v2/groups/{id}/members/current 请求。
func groupMembershipRoute(w http.ResponseWriter, r *http.Request, codec *auth.TokenManager, repo SessionRepository) bool {
	join := r.Method == http.MethodPost
	if !join && r.Method != http.MethodDelete {
		return false
	}
	path, ok := strings.CutPrefix(r.URL.EscapedPath(), "/api/v2/groups/")
	raw, match := strings.CutSuffix(path, "/members/current")
	if !ok || !match || raw == "" || strings.Contains(raw, "/") {
		return false
	}
	user, group, valid := interactionIdentity(w, r, codec, repo, raw)
	if !valid {
		return true
	}
	invite := ""
	if join {
		var err bool
		invite, err = groupInviteBody(r)
		if err {
			respond(w, 400, 40001, "invite_code 参数错误", nil)
			return true
		}
	}
	store, ok := repo.(groupMembershipChange)
	if !ok {
		respond(w, 500, 50001, "服务器内部错误", nil)
		return true
	}
	result, err := store.ChangeGroupMembership(r.Context(), user, group, join, invite)
	var failure *groupMembershipFailure
	switch {
	case errors.As(err, &failure):
		respond(w, failure.status, failure.status*100+1, failure.message, nil)
	case err != nil:
		respond(w, 500, 50001, "服务器内部错误", nil)
	case !join:
		respond(w, 200, 200, "left group", nil)
	case result.Status == "pending":
		respond(w, 200, 200, "pending approval", result)
	default:
		respond(w, 200, 200, "joined", result)
	}
	return true
}

// groupInviteBody 从加群请求体中解析可选的 invite_code（限制 1 MiB 请求体、兼容空请求体、按 JS 空白规则裁剪并统一转大写且不超过 32 字节）。
func groupInviteBody(r *http.Request) (string, bool) {
	raw, err := io.ReadAll(io.LimitReader(r.Body, (1<<20)+1))
	if err != nil || len(raw) > 1<<20 {
		return "", true
	}
	// 允许不传请求体直接加入公开/需审批群组。
	if len(bytes.TrimSpace(raw)) == 0 {
		return "", false
	}
	var body map[string]any
	if json.Unmarshal(raw, &body) != nil || body == nil {
		return "", true
	}
	if body["invite_code"] == nil {
		return "", false
	}
	value, ok := body["invite_code"].(string)
	if !ok {
		return "", true
	}
	value = cases.Upper(language.Und).String(strings.TrimFunc(value, jsTrimSpace))
	return value, len(value) > 32
}
