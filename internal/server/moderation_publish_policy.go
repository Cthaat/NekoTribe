// 本文件实现内容发布前的账号发布资格校验（如发帖、评论等写路径守卫）。
// 上下游交互：加载 contracts.ModerationPublishPolicyContract 契约；由发布事务在已开启的 *sql.Tx 中调用 checkPublishAccess，
// 并与 moderation_user_actions.go 等账号限制/状态变更事务共享同一用户行锁以串行化并发判断。
// 关键不变量：先锁用户行再评估发布许可，避免在封禁或禁言并发提交瞬间发生越权发布。
package server

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"

	"github.com/Cthaat/NekoTribe/backend-go/contracts"
)

// publishPolicy 在初始化时加载发布策略契约，包含拒绝提示文案及锁行/资格判定 SQL。
var publishPolicy = func() struct {
	Message string
	SQL     map[string]string
} {
	var spec struct {
		Message string
		SQL     map[string]string
	}
	if err := json.Unmarshal(contracts.ModerationPublishPolicyContract, &spec); err != nil {
		panic("invalid moderation publish policy")
	}
	return spec
}()

// errPublishForbidden 表示目标用户不存在、处于停用/封禁状态或命中有效发布限制。
var errPublishForbidden = errors.New("moderation publishing denied")

// The target account lock is shared with the restriction and account-state writers.
// checkPublishAccess 在事务 tx 内锁定目标用户并核验其当前是否允许发布内容：
// 用户不存在或 allowed != 1 返回 errPublishForbidden，其他查询失败返回 errSessionStore。
func checkPublishAccess(ctx context.Context, tx *sql.Tx, user int64) error {
	key := sql.Named("user_id", user)
	var id int64
	// 先对用户主记录加行锁，与封禁/禁言写入互斥，保证后续资格判定基于最新已提交状态。
	err := tx.QueryRowContext(ctx, publishPolicy.SQL["lock"], key).Scan(&id)
	if errors.Is(err, sql.ErrNoRows) {
		return errPublishForbidden
	}
	if err != nil {
		return errSessionStore
	}
	var allowed int64
	if err := tx.QueryRowContext(ctx, publishPolicy.SQL["allowed"], key).Scan(&allowed); err != nil {
		return errSessionStore
	}
	if allowed != 1 {
		return errPublishForbidden
	}
	return nil
}
