// 文件职责：处理群组聊天频道的个人状态变更（已读游标推进与免打扰开关）。
// 核心流程：解析 PUT /api/v2/chat/channels/{id}/(read-status|mute-status) 请求 ->
// 加锁校验频道访问权限 -> 在 Oracle 事务内幂等更新已读/免打扰表 -> 提交后触发未读计数刷新。
// 上下游交互：依赖 chat_socket.go/chat_channels.go 的权限与锁 SQL、chat_thread_legacy.go/chat_thread_viewer.go
// 的话题可见性过滤，以及 unreadCommitted 通知机制。
package server

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"strings"

	"github.com/Cthaat/NekoTribe/backend-go/internal/auth"
)

// chatChannelStatusStore 定义频道已读游标与免打扰状态的持久化契约。
type chatChannelStatusStore interface {
	SetChatChannelRead(context.Context, int64, int64, int64) (chatChannelRead, error)
	SetChatChannelMute(context.Context, int64, int64, bool) error
}

// chatChannelRead 表示更新已读状态后返回给客户端的频道未读快照。
type chatChannelRead struct {
	ChannelID int64  `json:"channel_id"`
	LastRead  *int64 `json:"last_read_message_id"`
	Unread    int64  `json:"unread_count"`
}

// errChatReadMessage 表示显式指定的已读目标消息不存在、已删除或不在当前频道可见范围内。
var errChatReadMessage = errors.New("message is unavailable in this channel")

// chatChannelGroupSQL 用于在加群锁前查询未删除频道所属的群组 ID。
const chatChannelGroupSQL = "SELECT group_id FROM n_chat_channels WHERE channel_id=:channel_id AND is_deleted=0"

// chatReadTargetSQL 计算本次可推进到的目标消息 ID：target=0 时取频道最新消息，否则精确校验目标消息存在。
const chatReadTargetSQL = `SELECT MAX(message_id) AS message_id FROM n_chat_messages
WHERE channel_id=:channel_id AND is_deleted=0 AND (:target=0 OR message_id=:target)`

// mergeChatReadSQL 幂等写入已读记录，并通过比较保证 last_read_message_id 单调递增而不回退。
const mergeChatReadSQL = `MERGE INTO n_chat_channel_reads r USING
(SELECT :channel_id AS channel_id,:user_id AS user_id,:message_id AS message_id FROM dual) src
ON (r.channel_id=src.channel_id AND r.user_id=src.user_id)
WHEN MATCHED THEN UPDATE SET r.last_read_message_id=CASE
 WHEN NVL(src.message_id,0)>NVL(r.last_read_message_id,0) THEN src.message_id ELSE r.last_read_message_id END,
 r.last_read_at=CURRENT_TIMESTAMP
WHEN NOT MATCHED THEN INSERT (channel_id,user_id,last_read_message_id,last_read_at)
VALUES (src.channel_id,src.user_id,src.message_id,CURRENT_TIMESTAMP)`

// chatReadResultSQL 在更新已读游标后回读最终已读位置与剩余未读消息总数。
const chatReadResultSQL = `SELECT r.last_read_message_id,
(SELECT COUNT(*) FROM n_chat_messages m WHERE m.channel_id=r.channel_id
 AND m.is_deleted=0 AND m.message_id>NVL(r.last_read_message_id,0)) AS unread_count
FROM n_chat_channel_reads r WHERE r.channel_id=:channel_id AND r.user_id=:user_id`

// mergeChatMuteSQL 幂等插入免打扰记录，重复开启静音不会产生主键冲突。
const mergeChatMuteSQL = `MERGE INTO n_chat_channel_mutes m USING
(SELECT :channel_id AS channel_id,:user_id AS user_id FROM dual) src
ON (m.channel_id=src.channel_id AND m.user_id=src.user_id)
WHEN NOT MATCHED THEN INSERT (channel_id,user_id) VALUES (src.channel_id,src.user_id)`

// deleteChatMuteSQL 移除用户的频道免打扰记录。
const deleteChatMuteSQL = "DELETE FROM n_chat_channel_mutes WHERE channel_id=:channel_id AND user_id=:user_id"

// lockChatChannelAccess 在当前事务中对频道访问权限执行“预检 -> 锁群 -> 锁成员复检”序列。
// 关键不变量：必须先验证权限再获取群行锁以减少无关用户争锁，随后按固定顺序锁定群组行与成员角色行，
// 防止并发退群、封禁、删频道或私密频道权限变更导致越权操作。
func lockChatChannelAccess(ctx context.Context, tx *sql.Tx, user, channel int64) error {
	userBind, channelBind := sql.Named("user_id", user), sql.Named("channel_id", channel)
	var ignored, group int64
	// Check access before taking the group lock, then lock and recheck membership.
	if err := tx.QueryRowContext(ctx, readChatChannelSQL, userBind, channelBind).Scan(&ignored); err != nil {
		return chatChannelAccessError(err)
	}
	if err := tx.QueryRowContext(ctx, chatChannelGroupSQL, channelBind).Scan(&group); err != nil {
		return chatChannelAccessError(err)
	}
	if err := tx.QueryRowContext(ctx, lockChatGroupSQL, sql.Named("group_id", group)).Scan(&ignored); err != nil {
		return chatChannelAccessError(err)
	}
	if err := tx.QueryRowContext(ctx, readChatChannelSQL+" FOR UPDATE OF gm.role", userBind, channelBind).Scan(&ignored); err != nil {
		return chatChannelAccessError(err)
	}
	return nil
}

// SetChatChannelRead 推进用户在指定频道的已读消息游标并返回最新未读数。
// 当 target 为 0 时标记为当前可见最新消息；开启话题列时会对目标消息、未读数和回读游标均施加可见性过滤，
// 避免将不可见的话题回复或已屏蔽消息暴露为已读基准。
func (s OracleSessions) SetChatChannelRead(ctx context.Context, user, channel, target int64) (chatChannelRead, error) {
	out := chatChannelRead{ChannelID: channel}
	tx, err := s.DB.BeginTx(ctx, nil)
	if err != nil {
		return out, errSessionStore
	}
	defer tx.Rollback()
	if err := lockChatChannelAccess(ctx, tx, user, channel); err != nil {
		return out, err
	}
	channelBind, userBind := sql.Named("channel_id", channel), sql.Named("user_id", user)
	// 检测表结构是否包含 thread_root_id，决定是否注入话题/拉黑/入群时间可见性守卫。
	threaded, err := chatThreadColumn(ctx, tx)
	if err != nil {
		return out, err
	}
	view := threadViewer(ctx, user)
	targetSQL, resultSQL := chatReadTargetSQL, chatReadResultSQL
	if threaded {
		targetSQL = strings.Replace(targetSQL, "FROM n_chat_messages", "FROM n_chat_messages m", 1) + view.guard("m")
		resultSQL = strings.Replace(resultSQL, "m.is_deleted=0", "m.is_deleted=0"+view.guard("m"), 1)
	}
	if threaded {
		// 若已存储的 last_read_message_id 指向被删除或对当前观察者不可见的消息，则对外脱敏为 NULL。
		resultSQL = strings.Replace(resultSQL, "SELECT r.last_read_message_id,", `SELECT (SELECT mr.message_id FROM n_chat_messages mr WHERE mr.message_id=r.last_read_message_id AND mr.channel_id=r.channel_id AND mr.is_deleted=0`+view.guard("mr")+"),", 1)
	}
	var candidate, current sql.NullInt64
	if err := tx.QueryRowContext(ctx, targetSQL, view.binds(targetSQL, channelBind, sql.Named("target", target))...).Scan(&candidate); err != nil {
		return out, errSessionStore
	}
	// 调用方显式指定了消息 ID 但未查到合法候选行，视为无效目标而非空频道。
	if target != 0 && !candidate.Valid {
		return out, errChatReadMessage
	}
	if _, err := tx.ExecContext(ctx, mergeChatReadSQL, channelBind, userBind, sql.Named("message_id", candidate)); err != nil {
		return out, errSessionStore
	}
	if err := tx.QueryRowContext(ctx, resultSQL, view.binds(resultSQL, channelBind, userBind)...).Scan(&current, &out.Unread); err != nil || tx.Commit() != nil {
		return out, errSessionStore
	}
	// 仅在事务成功提交后异步通知未读聚合变更，避免回滚导致幽灵推送。
	unreadCommitted(ctx, user)
	if current.Valid {
		out.LastRead = &current.Int64
	}
	return out, nil
}

// SetChatChannelMute 在校验并锁定频道访问权限后，幂等开启或取消用户的频道免打扰设置。
func (s OracleSessions) SetChatChannelMute(ctx context.Context, user, channel int64, mute bool) error {
	tx, err := s.DB.BeginTx(ctx, nil)
	if err != nil {
		return errSessionStore
	}
	defer tx.Rollback()
	if err := lockChatChannelAccess(ctx, tx, user, channel); err != nil {
		return err
	}
	query := deleteChatMuteSQL
	if mute {
		query = mergeChatMuteSQL
	}
	if _, err := tx.ExecContext(ctx, query, sql.Named("channel_id", channel), sql.Named("user_id", user)); err != nil || tx.Commit() != nil {
		return errSessionStore
	}
	return nil
}

// chatChannelStatusRoute 路由并处理 PUT /api/v2/chat/channels/{id}/read-status 与 mute-status。
// 返回值表示请求路径和方法是否被本处理器命中；read-status 允许空请求体（表示全部已读），mute-status 要求非空 JSON 对象。
func chatChannelStatusRoute(w http.ResponseWriter, r *http.Request, codec *auth.TokenManager, repository SessionRepository) bool {
	path, ok := strings.CutPrefix(r.URL.EscapedPath(), "/api/v2/chat/channels/")
	id, status, split := strings.Cut(path, "/")
	if r.Method != http.MethodPut || !ok || !split || id == "" || (status != "read-status" && status != "mute-status") {
		return false
	}
	user, channel, valid := interactionIdentity(w, r, codec, repository, id)
	if !valid {
		return true
	}
	read := status == "read-status"
	// 限制请求体最大为 1 MiB，多读 1 字节以检测超限输入。
	raw, err := io.ReadAll(io.LimitReader(r.Body, (1<<20)+1))
	var body map[string]any
	if err != nil || len(raw) > 1<<20 ||
		((!read || len(strings.TrimSpace(string(raw))) != 0) && json.Unmarshal(raw, &body) != nil) ||
		(!read && body == nil) {
		respond(w, 400, 40001, "请求体格式错误", nil)
		return true
	}
	var target int64
	if value := body["last_read_message_id"]; read && value != nil {
		// 仅接受安全整数范围内的正整数消息 ID，避免浮点数舍入或非法值进入数据库。
		number, valid := value.(float64)
		if !valid || number < 1 || number > maxSocketID || float64(int64(number)) != number {
			respond(w, 400, 40001, "last_read_message_id 参数错误", nil)
			return true
		}
		target = int64(number)
	}
	store, ok := repository.(chatChannelStatusStore)
	if !ok {
		respond(w, 500, 50001, "服务器内部错误", nil)
		return true
	}
	var data any
	message := "chat read status updated"
	if read {
		data, err = store.SetChatChannelRead(r.Context(), user, channel, target)
	} else {
		mute := chatChannelBoolean(body["is_muted"])
		err = store.SetChatChannelMute(r.Context(), user, channel, mute)
		data = struct {
			ChannelID int64 `json:"channel_id"`
			IsMuted   bool  `json:"is_muted"`
		}{channel, mute}
		message = "chat channel mute status updated"
	}
	switch {
	case errors.Is(err, errChatThreadUnavailable):
		respond(w, 503, 50301, "聊天暂不可用", nil)
	case errors.Is(err, errChatGroupForbidden):
		respond(w, 403, 40301, "无权访问该聊天频道", nil)
	case errors.Is(err, errChatReadMessage):
		respond(w, 400, 40001, "已读消息不存在或不属于该频道", nil)
	case err != nil:
		respond(w, 500, 50001, "服务器内部错误", nil)
	default:
		respond(w, 200, 200, message, data)
	}
	return true
}
