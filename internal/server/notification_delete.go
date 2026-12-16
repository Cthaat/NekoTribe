// notification_delete.go 负责单条通知软删除与恢复的 HTTP 路由处理及 Oracle 持久化逻辑。
// 核心流程：通过 interactionIdentity 完成鉴权与 ID 校验 -> 更新 n_notifications.deleted_at -> 刷新未读数并推送删除/恢复事件。
// 约束：软删除仅作用于尚未删除的记录，恢复操作将 deleted_at 置空并受 user_id 归属约束。

package server

import (
	"context"
	"database/sql"
	"errors"
	"log"
	"net/http"

	"github.com/Cthaat/NekoTribe/backend-go/internal/auth"
)

// notificationDeleteStore 定义通知软删除与恢复的仓储能力接口。
type notificationDeleteStore interface {
	SetNotificationDeleted(context.Context, int64, int64, bool) (*string, bool, error)
}

// setNotificationDeleted 处理单条通知删除（restore=false）或恢复（restore=true）请求，
// 成功后通过 NotificationPublisher 推送对应类型的实时事件。
func setNotificationDeleted(w http.ResponseWriter, r *http.Request, codec *auth.TokenManager, repository SessionRepository, config RefreshConfig, raw string, restore bool) {
	// 复用交互鉴权逻辑，同时校验登录态与路径中的正整数通知 ID。
	user, id, valid := interactionIdentity(w, r, codec, repository, raw)
	if !valid {
		return
	}
	store, ok := repository.(notificationDeleteStore)
	if !ok {
		respond(w, 500, 50001, "服务器内部错误", nil)
		return
	}
	date, found, err := store.SetNotificationDeleted(r.Context(), user, id, restore)
	if err != nil {
		respond(w, 500, 50001, "服务器内部错误", nil)
		return
	}
	if !found {
		respond(w, 404, 40401, "通知不存在", nil)
		return
	}
	data := map[string]any{"notification_id": id, "deleted_at": date}
	kind := "notification_deleted"
	if restore {
		kind = "notification_restored"
	}
	// 实时事件推送失败仅打日志，不阻断已落库的删除/恢复响应。
	if config.NotificationPublisher == nil || config.NotificationPublisher.Publish(r.Context(), user, kind, data) != nil {
		log.Print("notification delivery unavailable")
	}
	if restore {
		respond(w, 200, 200, "success", data)
	} else {
		respond(w, 200, 200, "notification deleted", nil)
	}
}

// SetNotificationDeleted 切换指定用户单条通知的软删除状态，返回数据库中的 deleted_at 时间及是否命中记录。
func (s OracleSessions) SetNotificationDeleted(ctx context.Context, user, id int64, restore bool) (*string, bool, error) {
	// 软删除附加 deleted_at IS NULL 条件避免重复覆盖删除时间；恢复时直接置 NULL。
	query := `UPDATE n_notifications SET deleted_at=CURRENT_TIMESTAMP WHERE notification_id=:notification_id AND user_id=:user_id AND deleted_at IS NULL`
	if restore {
		query = `UPDATE n_notifications SET deleted_at=NULL WHERE notification_id=:notification_id AND user_id=:user_id`
	}
	changed, err := s.execute(ctx, query, sql.Named("notification_id", id), sql.Named("user_id", user))
	if err != nil {
		return nil, false, err
	}
	if changed == 0 {
		return nil, false, nil
	}
	// 状态变化可能影响未读数统计，通知未读汇总状态失效。
	unreadCommitted(ctx, user)
	if restore {
		return nil, true, nil
	}
	// 软删除分支回查数据库生成的 CURRENT_TIMESTAMP，保持与数据库时钟一致。
	var deletedAt sql.NullTime
	err = s.DB.QueryRowContext(ctx, `SELECT deleted_at FROM n_notifications WHERE notification_id=:notification_id AND user_id=:user_id`, sql.Named("notification_id", id), sql.Named("user_id", user)).Scan(&deletedAt)
	if errors.Is(err, sql.ErrNoRows) {
		return nil, true, nil
	}
	if err != nil {
		return nil, false, errSessionStore
	}
	return profileDate(deletedAt), true, nil
}
