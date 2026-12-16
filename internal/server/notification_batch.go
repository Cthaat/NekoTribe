// notification_batch.go 负责通知批量已读/未读状态更新的 HTTP 处理与 Oracle 持久化逻辑。
// 核心流程：校验访问令牌与会话 -> 解析兼容 JSON/表单的批量请求体 -> 更新 n_notifications -> 通知未读计数同步并广播实时事件。
// 约束：省略 notification_ids 时按用户全量更新未删除通知；指定 ID 列表时上限为 1000 条且须为 JS 安全正整数。

package server

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"io"
	"log"
	"math"
	"mime"
	"net/http"
	"net/url"
	"strings"

	"github.com/Cthaat/NekoTribe/backend-go/internal/auth"
)

// notificationBatchStore 定义批量更新用户通知已读状态的仓储接口。
type notificationBatchStore interface {
	BatchSetNotificationRead(context.Context, int64, []int64, bool) (int64, error)
}

// errNotificationBatchIDs 表示请求中的 notification_ids 类型、长度或数值范围非法。
var errNotificationBatchIDs = errors.New("invalid notification IDs")

// notificationBatchBody 解析批量已读请求体，返回目标通知 ID 列表（空切片表示全量）及目标已读状态。
// 限制载荷不超过 1MiB、拒绝 text/* 类型，并兼容 x-www-form-urlencoded 与 JSON 对象格式。
func notificationBatchBody(r *http.Request) ([]int64, bool, error) {
	// 读取至多 1MiB+1 字节以检测超长请求体。
	body, err := io.ReadAll(io.LimitReader(r.Body, (1<<20)+1))
	if err != nil || len(body) > 1<<20 {
		return nil, false, errSessionStore
	}
	media, _, _ := mime.ParseMediaType(r.Header.Get("Content-Type"))
	if strings.HasPrefix(media, "text/") {
		return nil, false, errSessionStore
	}
	var object map[string]any
	if media == "application/x-www-form-urlencoded" {
		// 将表单键值对转换为与 JSON 一致的 map 结构，单值展平、多值保留切片。
		values, err := url.ParseQuery(string(body))
		if err != nil {
			return nil, false, errSessionStore
		}
		object = make(map[string]any)
		for key, values := range values {
			if len(values) == 1 {
				object[key] = values[0]
			} else {
				object[key] = values
			}
		}
	} else if json.Unmarshal(body, &object) != nil || object == nil {
		return nil, false, errSessionStore
	}
	var ids []int64
	if raw, exists := object["notification_ids"]; exists {
		// 若显式传入 notification_ids，要求必须为数组且单次最多 1000 条。
		values, ok := raw.([]any)
		if !ok || len(values) > 1000 {
			return nil, false, errNotificationBatchIDs
		}
		ids = make([]int64, 0, len(values))
		for _, value := range values {
			// JSON 数字解码为 float64，校验为 1..2^53-1 范围内的整数以避免精度丢失。
			number, ok := value.(float64)
			if !ok || number < 1 || number > 9007199254740991 || math.Trunc(number) != number {
				return nil, false, errNotificationBatchIDs
			}
			ids = append(ids, int64(number))
		}
	}
	return ids, readFlag(object["is_read"]), nil
}

// setNotificationBatchRead 处理批量标记通知已读/未读的 HTTP 请求，并在落库成功后广播实时同步事件。
func setNotificationBatchRead(w http.ResponseWriter, r *http.Request, codec *auth.TokenManager, repository SessionRepository, config RefreshConfig) {
	w.Header().Set("Cache-Control", "private, no-store")
	token := accessToken(r)
	if token == "" {
		respond(w, 401, 40101, "请先登录", nil)
		return
	}
	// 校验 Access Token 签名与类型，并通过 Touch 确认会话未吊销且刷新活跃时间。
	claims, err := codec.Verify(token, auth.Access)
	if err != nil {
		respond(w, 401, 40101, "Token无效或已过期", nil)
		return
	}
	if n, err := repository.Touch(r.Context(), claims); err != nil || n != 1 {
		respond(w, 401, 40101, "Token无效或已过期", nil)
		return
	}
	ids, read, err := notificationBatchBody(r)
	if err != nil {
		message := "请求体必须是 JSON 对象"
		if errors.Is(err, errNotificationBatchIDs) {
			message = "notification_ids 参数错误"
		}
		respond(w, 400, 40001, message, nil)
		return
	}
	store, ok := repository.(notificationBatchStore)
	if !ok {
		respond(w, 500, 50001, "服务器内部错误", nil)
		return
	}
	updated, err := store.BatchSetNotificationRead(r.Context(), claims.UserID, ids, read)
	if err != nil {
		respond(w, 500, 50001, "服务器内部错误", nil)
		return
	}
	// 构造实时推送载荷：空 ID 列表通过 all=true 标识全量更新，否则透传目标 ID 列表。
	flag := int64(0)
	if read {
		flag = 1
	}
	data := map[string]any{"is_read": flag, "updated_count": updated}
	if len(ids) == 0 {
		data["all"] = true
	} else {
		data["notification_ids"] = ids
	}
	// 实时事件推送为尽力而为，不可用时仅记日志不回滚数据库结果。
	if config.NotificationPublisher == nil || config.NotificationPublisher.Publish(r.Context(), claims.UserID, "notifications_read_status_updated", data) != nil {
		log.Print("notification delivery unavailable")
	}
	respond(w, 200, 200, "success", map[string]any{"updated_count": updated})
}

// BatchSetNotificationRead 在 Oracle 中批量更新指定用户的通知已读状态与 read_at，
// 实际产生变更行时调用 unreadCommitted 通知未读计数缓存刷新。
func (s OracleSessions) BatchSetNotificationRead(ctx context.Context, user int64, ids []int64, read bool) (int64, error) {
	flag := int64(0)
	if read {
		flag = 1
	}
	base := `UPDATE n_notifications SET is_read=:is_read,read_at=CASE WHEN :is_read=1 THEN CURRENT_TIMESTAMP ELSE NULL END WHERE user_id=:user_id`
	if len(ids) == 0 {
		// 全量模式仅更新未软删除的通知记录。
		count, err := s.execute(ctx, base+` AND deleted_at IS NULL`, sql.Named("is_read", flag), sql.Named("user_id", user))
		if err == nil && count > 0 {
			unreadCommitted(ctx, user)
		}
		return count, err
	}
	var total int64
	// 即使后续某条执行失败，只要前面已有提交生效的行，退出时也须刷新未读计数。
	defer func() {
		if total > 0 {
			unreadCommitted(ctx, user)
		}
	}()
	// 逐条按 (user_id, notification_id) 更新，避免超长 IN 子句并保证用户归属隔离。
	for _, id := range ids {
		count, err := s.execute(ctx, base+` AND notification_id=:notification_id`, sql.Named("is_read", flag), sql.Named("user_id", user), sql.Named("notification_id", id))
		if err != nil {
			return 0, err
		}
		total += count
	}
	return total, nil
}
