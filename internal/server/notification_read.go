// notification_read.go 负责单条通知已读/未读状态更新的 HTTP 处理与 Oracle 持久化逻辑。
// 核心流程：校验登录态与路径通知 ID -> 解析 is_read 标志（兼容 JSON/表单及多类型真值）-> 更新数据库并回读 read_at -> 广播实时事件。
// 同时提供 readFlag 供批量已读接口（notification_batch.go）复用一致的真值判定规则。

package server

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"io"
	"log"
	"mime"
	"net/http"
	"net/url"
	"strings"

	"github.com/Cthaat/NekoTribe/backend-go/internal/auth"
)

// NotificationReadResult 描述单条通知已读状态变更后的响应结构。
type NotificationReadResult struct {
	NotificationID int64   `json:"notification_id"`
	IsRead         int64   `json:"is_read"`
	ReadAt         *string `json:"read_at"`
}

// notificationReadStore 定义更新单条通知已读状态的仓储接口。
type notificationReadStore interface {
	SetNotificationRead(context.Context, int64, int64, bool) (NotificationReadResult, bool, error)
}

// readFlag 将请求中的 is_read 字段按兼容规则转换为布尔值：
// 支持 bool、数值 1 以及不区分大小写的 "1"/"true"/"yes"，其余值统一视为 false。
func readFlag(value any) bool {
	switch v := value.(type) {
	case bool:
		return v
	case float64:
		return v == 1
	case string:
		s := strings.ToLower(v)
		return s == "1" || s == "true" || s == "yes"
	default:
		return false
	}
}

// notificationReadBody 解析单条已读请求体中的 is_read 标志，限制载荷不超过 1MiB 并拒绝 text/* 类型。
func notificationReadBody(r *http.Request) (bool, error) {
	body, err := io.ReadAll(io.LimitReader(r.Body, (1<<20)+1))
	if err != nil || len(body) > 1<<20 {
		return false, errSessionStore
	}
	media, _, _ := mime.ParseMediaType(r.Header.Get("Content-Type"))
	if strings.HasPrefix(media, "text/") {
		return false, errSessionStore
	}
	if media == "application/x-www-form-urlencoded" {
		values, err := url.ParseQuery(string(body))
		if err != nil {
			return false, errSessionStore
		}
		// 表单缺少 is_read 或出现同名多值时按未读（false）处理。
		if len(values["is_read"]) != 1 {
			return false, nil
		}
		return readFlag(values.Get("is_read")), nil
	}
	var object map[string]any
	if json.Unmarshal(body, &object) != nil || object == nil {
		return false, errSessionStore
	}
	return readFlag(object["is_read"]), nil
}

// setNotificationRead 处理单条通知已读/未读状态更新的 HTTP 请求，并在落库后推送实时同步事件。
func setNotificationRead(w http.ResponseWriter, r *http.Request, codec *auth.TokenManager, repository SessionRepository, config RefreshConfig, raw string) {
	user, id, valid := interactionIdentity(w, r, codec, repository, raw)
	if !valid {
		return
	}
	read, err := notificationReadBody(r)
	if err != nil {
		respond(w, 400, 40001, "请求体必须是 JSON 对象", nil)
		return
	}
	store, ok := repository.(notificationReadStore)
	if !ok {
		respond(w, 500, 50001, "服务器内部错误", nil)
		return
	}
	result, found, err := store.SetNotificationRead(r.Context(), user, id, read)
	if err != nil {
		respond(w, 500, 50001, "服务器内部错误", nil)
		return
	}
	if !found {
		respond(w, 404, 40401, "通知不存在", nil)
		return
	}
	data := map[string]interface{}{"notification_id": result.NotificationID, "is_read": result.IsRead, "read_at": result.ReadAt}
	// 实时通知推送失败仅记录日志，保证主写操作正常响应。
	if config.NotificationPublisher == nil || config.NotificationPublisher.Publish(r.Context(), user, "notification_read_status_updated", data) != nil {
		log.Print("notification delivery unavailable")
	}
	respond(w, 200, 200, "success", result)
}

// SetNotificationRead 更新指定用户单条通知的已读状态与 read_at，触发未读计数同步并回查最新状态。
func (s OracleSessions) SetNotificationRead(ctx context.Context, user, id int64, read bool) (NotificationReadResult, bool, error) {
	flag := int64(0)
	if read {
		flag = 1
	}
	// 标记已读时由数据库写入 CURRENT_TIMESTAMP，取消已读时清空 read_at。
	changed, err := s.execute(ctx, `UPDATE n_notifications SET is_read=:is_read,read_at=CASE WHEN :is_read=1 THEN CURRENT_TIMESTAMP ELSE NULL END WHERE notification_id=:notification_id AND user_id=:user_id`, sql.Named("is_read", flag), sql.Named("notification_id", id), sql.Named("user_id", user))
	if err != nil {
		return NotificationReadResult{}, false, err
	}
	if changed == 0 {
		return NotificationReadResult{}, false, nil
	}
	unreadCommitted(ctx, user)
	// 回读更新后的记录，以返回数据库权威的 read_at 时间戳。
	var result NotificationReadResult
	var readAt sql.NullTime
	err = s.DB.QueryRowContext(ctx, `SELECT notification_id,is_read,read_at FROM n_notifications WHERE notification_id=:notification_id AND user_id=:user_id`, sql.Named("notification_id", id), sql.Named("user_id", user)).Scan(&result.NotificationID, &result.IsRead, &readAt)
	if errors.Is(err, sql.ErrNoRows) {
		return NotificationReadResult{}, false, nil
	}
	if err != nil {
		return NotificationReadResult{}, false, errSessionStore
	}
	result.ReadAt = profileDate(readAt)
	return result, true, nil
}
