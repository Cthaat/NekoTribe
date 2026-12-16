// 群组所有权转让接口（PUT /api/v2/groups/{id}/ownership）的路由处理与 Oracle 原子事务实现。
// 核心流程：鉴权并校验 new_owner_id 合法性 -> 事务内依次锁住群组与双方成员行 -> 校验操作者为活跃群主且目标为活跃非群主成员 -> 降级原群主、晋升新群主、更新群主字段并记录审计日志。
// 关键不变量：所有权变更的 4 条 SQL 写操作均要求精确影响 1 行，确保群内始终有且仅有一名 owner 与 n_groups.owner_id 保持一致。
package server

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"strings"

	"github.com/Cthaat/NekoTribe/backend-go/internal/auth"
)

// groupOwnershipStore 定义群主转让的持久化事务接口。
type groupOwnershipStore interface {
	TransferGroupOwnership(context.Context, int64, int64, int64) error
}

// 群主转让三步更新 SQL：原群主降为 admin、新成员升为 owner、主表同步 owner_id，均带状态前置条件防止并发漂移。
const demoteGroupOwnerSQL = `UPDATE n_group_members SET role='admin' WHERE group_id=:group_id AND user_id=:user_id AND role='owner' AND status='active'`
const promoteGroupOwnerSQL = `UPDATE n_group_members SET role='owner' WHERE group_id=:group_id AND user_id=:user_id AND role<>'owner' AND status='active'`
const transferGroupOwnershipSQL = `UPDATE n_groups SET owner_id=:new_owner_id WHERE group_id=:group_id AND owner_id=:old_owner_id AND is_active=1 AND is_deleted=0`

// TransferGroupOwnership 在单个事务内将群组 group 的所有权从 actor 转让给 target，并在提交后刷新双方未读状态。
func (s OracleSessions) TransferGroupOwnership(ctx context.Context, actor, group, target int64) error {
	tx, err := s.DB.BeginTx(ctx, nil)
	if err != nil {
		return errSessionStore
	}
	defer tx.Rollback()

	gb := sql.Named("group_id", group)
	oldMember := sql.Named("user_id", actor)
	newMember := sql.Named("user_id", target)
	var owner, approval, active, deleted int64
	var privacy string
	// 先锁住群组主记录，串行化同一群组的成员及所有权并发变更。
	err = tx.QueryRowContext(ctx, membershipGroupSQL, gb).Scan(&owner, &privacy, &approval, &active, &deleted)
	if errors.Is(err, sql.ErrNoRows) || err == nil && (active != 1 || deleted != 0) {
		return &groupMembershipFailure{404, "群组不存在"}
	}
	if err != nil {
		return errSessionStore
	}
	// 双重核验主表 owner_id 与成员表 role/status，确保操作者确为当前活跃群主。
	denied := &groupMembershipFailure{422, "只有群主可以转让群组"}
	if actor != owner {
		return denied
	}
	var role, status string
	err = tx.QueryRowContext(ctx, membershipReadSQL, gb, oldMember).Scan(&role, &status)
	if errors.Is(err, sql.ErrNoRows) || err == nil && (role != "owner" || status != "active") {
		return denied
	}
	if err != nil {
		return errSessionStore
	}
	if actor == target {
		return &groupMembershipFailure{422, "不能转让给自己"}
	}

	// 锁定并核验接任成员存在且处于活跃非群主状态（排除 pending/muted/banned）。
	err = tx.QueryRowContext(ctx, membershipReadSQL, gb, newMember).Scan(&role, &status)
	if errors.Is(err, sql.ErrNoRows) {
		return &groupMembershipFailure{404, "成员不存在"}
	}
	if err != nil {
		return errSessionStore
	}
	if status != "active" || role == "owner" {
		return &groupMembershipFailure{422, "目标用户不是可接任的活跃成员"}
	}

	// 原子执行降级、晋升、更新群主以及写入 transfer_ownership 审计记录，任一步骤受影响行数不为 1 即回滚。
	if writeOneChatRow(ctx, tx, demoteGroupOwnerSQL, gb, oldMember) != nil ||
		writeOneChatRow(ctx, tx, promoteGroupOwnerSQL, gb, newMember) != nil ||
		writeOneChatRow(ctx, tx, transferGroupOwnershipSQL, gb, sql.Named("old_owner_id", actor), sql.Named("new_owner_id", target)) != nil ||
		writeOneChatRow(ctx, tx, groupAdmissionAuditSQL, gb, sql.Named("actor_id", actor), sql.Named("target_user_id", target),
			sql.Named("action", "transfer_ownership"), sql.Named("details", fmt.Sprintf(`{"from":%d,"to":%d}`, actor, target))) != nil ||
		tx.Commit() != nil {
		return errSessionStore
	}
	unreadCommitted(ctx, actor, target)
	return nil
}

// groupOwnershipRoute 处理 PUT /api/v2/groups/{id}/ownership 请求。
func groupOwnershipRoute(w http.ResponseWriter, r *http.Request, codec *auth.TokenManager, repo SessionRepository) bool {
	path, matched := strings.CutPrefix(r.URL.EscapedPath(), "/api/v2/groups/")
	id, ownership := strings.CutSuffix(path, "/ownership")
	if r.Method != http.MethodPut || !matched || !ownership || id == "" || strings.Contains(id, "/") {
		return false
	}
	actor, group, valid := interactionIdentity(w, r, codec, repo, id)
	if !valid {
		return true
	}

	// 读取 1 MiB 以内的 JSON 体，并校验 new_owner_id 为 [1, maxSocketID] 范围内的整数。
	raw, err := io.ReadAll(io.LimitReader(r.Body, (1<<20)+1))
	var fields map[string]json.RawMessage
	var target *float64
	if err != nil || len(raw) > 1<<20 || json.Unmarshal(raw, &fields) != nil ||
		json.Unmarshal(fields["new_owner_id"], &target) != nil || target == nil ||
		*target < 1 || *target > maxSocketID || float64(int64(*target)) != *target {
		respond(w, 400, 40001, "new_owner_id 参数错误", nil)
		return true
	}
	store, ok := repo.(groupOwnershipStore)
	if !ok {
		respond(w, 500, 50001, "服务器内部错误", nil)
		return true
	}
	err = store.TransferGroupOwnership(r.Context(), actor, group, int64(*target))
	var failure *groupMembershipFailure
	switch {
	case errors.As(err, &failure):
		respond(w, failure.status, failure.status*100+1, failure.message, nil)
	case err != nil:
		respond(w, 500, 50001, "服务器内部错误", nil)
	default:
		respond(w, 200, 200, "ownership transferred", map[string]int64{"group_id": group, "owner_id": int64(*target)})
	}
	return true
}
