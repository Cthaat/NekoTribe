// 本文件负责未读汇总失效提示事件（unread_summary_invalidated）的帧校验、上下文发布钩子注入及事务提交后的受众推送。
// 核心流程：在通知、私信、频道、群组或审核待办等写事务提交后，根据变更作用域查询受影响用户并按 64 人批次广播失效提示，驱动客户端增量刷新。
// 关键不变量：提示发布与上游 HTTP 请求取消信号解耦并设 2 秒超时，投递失败仅降级记录日志，不影响主业务结果。
package server

import (
	"context"
	"database/sql"
	"encoding/json"
	"log"
	"time"
)

// unreadHint 是通知客户端重新拉取未读汇总的实时事件名。
const unreadHint = "unread_summary_invalidated"

// validUnreadHint 严格校验跨实例或实时通道转发的未读失效帧，确保载荷仅包含非空 server_id。
func validUnreadHint(kind string, body []byte) bool {
	if kind != unreadHint {
		return false
	}
	data := strictSocketSignalData(body, "type", "data", "timestamp")
	var id string
	return len(data) == 1 && json.Unmarshal(data["server_id"], &id) == nil && id != ""
}

// unreadPublisher 抽象向指定用户集合推送未读汇总失效提示的能力。
type unreadPublisher interface {
	publishUnread(context.Context, ...int64) error
}

// publishUnread 通过用户级实时通道广播携带当前实例 server_id 的未读失效事件。
func (h *LocalPresenceEvents) publishUnread(ctx context.Context, users ...int64) error {
	return h.publishUserRealtime(ctx, unreadHint, map[string]any{"server_id": h.serverID}, users...)
}

// unreadPublisherKey 与 unreadChanges 用于在请求上下文中传递未读失效发布器及动态管理员策略读取函数。
type unreadPublisherKey struct{}
type unreadChanges struct {
	publisher unreadPublisher
	policy    func() (string, error)
}

// withUnreadPublisher 在启用未读汇总功能且事件总线支持发布未读事件时，将发布钩子注入请求上下文。
func withUnreadPublisher(ctx context.Context, config RefreshConfig) context.Context {
	p, ok := config.DirectEvents.(unreadPublisher)
	if !config.unreadSummary || !ok {
		return ctx
	}
	return context.WithValue(ctx, unreadPublisherKey{}, unreadChanges{p, config.unreadPolicy})
}

// Call only after the transaction that changed the counters has committed.
// A disconnected writer must not cancel delivery to the owner's other devices.
// unreadCommitted 在未读计数相关事务提交后向已知目标用户列表发送失效提示，
// 脱离原请求取消信号并限定 2 秒投递超时，失败时仅记日志不中断主流程。
func unreadCommitted(ctx context.Context, users ...int64) {
	hooks, ok := ctx.Value(unreadPublisherKey{}).(unreadChanges)
	if !ok || len(users) == 0 {
		return
	}
	delivery, cancel := context.WithTimeout(context.WithoutCancel(ctx), 2*time.Second)
	defer cancel()
	if err := hooks.publisher.publishUnread(delivery, users...); err != nil {
		log.Print("unread summary hint unavailable")
	}
}

// unreadChannelRecipients 查询有权访问指定频道的活跃群成员（私密频道仅限群主、管理员与版主）。
const unreadChannelRecipients = `SELECT gm.user_id FROM n_chat_channels c
 JOIN n_groups g ON g.group_id=c.group_id AND g.is_active=1 AND g.is_deleted=0
 JOIN n_group_members gm ON gm.group_id=g.group_id AND gm.status IN ('active','muted')
 WHERE c.channel_id=:channel_id AND (c.is_private=0 OR gm.role IN ('owner','admin','moderator'))`

// unreadGroupMembers 查询群组内活跃或禁言状态的成员列表。
const unreadGroupMembers = `SELECT user_id FROM n_group_members WHERE group_id=:group_id AND status IN ('active','muted')`

// unreadDissolvedGroup 在群组解散时合并群成员与当前仍有效且未用尽的待处理邀请受邀人。
const unreadDissolvedGroup = unreadGroupMembers + ` UNION SELECT invitee_id FROM n_group_invites
 WHERE group_id=:group_id AND invitee_id IS NOT NULL AND status='pending'
 AND (expires_at IS NULL OR expires_at>=CAST(SYSTIMESTAMP AS TIMESTAMP(9))) AND (max_uses IS NULL OR NVL(used_count,0)<max_uses)`

// unreadModerators 按动态管理员 JSON 账号数组匹配活跃用户的用户名或邮箱，用于审核待办变更通知。
const unreadModerators = `SELECT DISTINCT u.user_id FROM n_users u
 JOIN JSON_TABLE(:admins,'$[*]' COLUMNS(account VARCHAR2(4000) PATH '$')) a
 ON (LOWER(u.username)=a.account OR LOWER(u.email)=a.account) WHERE u.is_active=1 AND u.status='active'`

// unreadChannelChanged 在频道未读状态变化提交后向频道可见成员广播未读失效提示。
func (s OracleSessions) unreadChannelChanged(ctx context.Context, channel int64) {
	s.unreadAudience(ctx, unreadChannelRecipients, sql.Named("channel_id", channel))
}

// These queries choose server-side recipients, including members who are not
// subscribed to a room. Keep both the recipient buffer and delivery time bounded.
// unreadAudience 流式查询受众用户 ID，并以 64 人为固定批次推送未读失效提示，
// 共享 2 秒独立超时上下文以控制数据库查询与广播总耗时。
func (s OracleSessions) unreadAudience(ctx context.Context, query string, bind sql.NamedArg) {
	hooks, ok := ctx.Value(unreadPublisherKey{}).(unreadChanges)
	if !ok {
		return
	}
	delivery, cancel := context.WithTimeout(context.WithoutCancel(ctx), 2*time.Second)
	defer cancel()
	rows, err := s.DB.QueryContext(delivery, query, bind)
	if err != nil {
		log.Print("unread summary recipients unavailable")
		return
	}
	defer rows.Close()
	users := make([]int64, 0, 64)
	for rows.Next() {
		var id int64
		if rows.Scan(&id) != nil {
			log.Print("unread summary recipient unavailable")
			return
		}
		users = append(users, id)
		// 达到单批容量上限时立刻刷出，限制内存占用并在推送失败时尽早中止。
		if len(users) == cap(users) {
			if hooks.publisher.publishUnread(delivery, users...) != nil {
				log.Print("unread summary hint unavailable")
				return
			}
			users = users[:0]
		}
	}
	if rows.Err() != nil {
		log.Print("unread summary recipients incomplete")
	}
	// 推送最后不足一整批的剩余受众。
	if len(users) > 0 && hooks.publisher.publishUnread(delivery, users...) != nil {
		log.Print("unread summary hint unavailable")
	}
}

// unreadModerationCommitted 在审核工单待办数量变更提交后，动态读取最新管理员策略并通知全部在册管理员。
func (s OracleSessions) unreadModerationCommitted(ctx context.Context) {
	hooks, ok := ctx.Value(unreadPublisherKey{}).(unreadChanges)
	if !ok {
		return
	}
	if hooks.policy == nil {
		return
	}
	accounts, err := hooks.policy()
	if err != nil {
		return
	}
	admins, err := unreadAdminJSON(accounts)
	if err == nil {
		s.unreadAudience(ctx, unreadModerators, sql.Named("admins", admins))
	}
}
