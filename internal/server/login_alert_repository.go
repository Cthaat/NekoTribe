// login_alert_repository.go 负责历史登录设备/IP 检索，以及新设备或异地登录告警的入库、站内实时推送与异步邮件通知。
// 核心流程：事务锁内通过 readLoginHistory 读取历史设备匹配数和最近一次 IP；命中告警条件后由 deliverLoginAlert 依次落库通知、推送 WebSocket 实时事件并异步发信。
// 关键不变量：登录告警全链路均为尽力而为（best-effort），存储、推送或邮件任一环节失败仅打日志降级，绝不阻断用户正常登录。
package server

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"log"
	"time"
)

// Read under the same per-account lock as the subsequent session INSERT.
// 在与后续会话 INSERT 相同的账号行锁内读取历史同指纹次数及最近一条会话 IP，避免并发登录产生误判。
const loginHistorySQL = `SELECT
  (SELECT COUNT(*) FROM n_auth_sessions WHERE user_id=:user_id AND NVL(device_fingerprint,'unknown')=:device_fingerprint),
  (SELECT ip_address FROM n_auth_sessions WHERE user_id=:user_id ORDER BY created_at DESC, session_id ASC FETCH FIRST 1 ROW ONLY)
FROM dual`

// loginHistory 记录新会话插入前的设备熟悉度及最近一次登录 IP，用于判定新设备与异地登录。
type loginHistory struct {
	knownDevice bool
	previousIP  string
}

// errLoginHistoryUnavailable 表示读取历史登录记录失败，上层据此返回 503 防止漏检安全告警。
var errLoginHistoryUnavailable = errors.New("login history unavailable")

// loginAlertSettingsSQL 查询活跃用户的登录告警开关、邮件通知开关与邮箱；未配置设置行时默认两者均为开启。
const loginAlertSettingsSQL = `SELECT NVL(us.login_alerts,1),NVL(us.email_notification_enabled,1),u.email FROM n_users u LEFT JOIN n_user_settings us ON us.user_id=u.user_id WHERE u.user_id=:user_id AND u.is_active=1`
const loginAlertTitle = "新设备登录提醒"

// LoginAlertDelivery 承载告警通知落库后的后续投递指令（目标邮箱、提醒文案及需推送的通知 ID）。
type LoginAlertDelivery struct {
	Email, Message string
	NotificationID int64
}

// loginAlertMailer 定义发送异常登录邮件告警的邮件客户端接口。
type loginAlertMailer interface {
	SendLoginAlert(context.Context, string, string, string, string) error
}

// deliverLoginAlert 编排登录告警的落库、实时站内推送与异步邮件投递；所有外部依赖错误均静默记日志以免影响登录主流程。
func deliverLoginAlert(ctx context.Context, store LoginRepository, config RefreshConfig, session LoginSession) {
	delivery, err := store.RecordLoginAlert(ctx, session)
	if err != nil {
		log.Print("login alert storage unavailable")
		return
	}
	// 若用户开启站内推送且已配置通知发布器，则读取刚落库的通知实体并推送 notification_created 实时事件。
	if delivery.NotificationID > 0 && config.NotificationPublisher != nil {
		item, found, err := store.NotificationByID(ctx, session.UserID, delivery.NotificationID)
		if err != nil || found && config.NotificationPublisher.Publish(ctx, session.UserID, "notification_created",
			map[string]any{"notification": item, "notification_type": "login_alert"}) != nil {
			log.Print("login alert push unavailable")
		}
	}
	// 邮件发送脱离当前 HTTP 请求取消信号（WithoutCancel），在 15 秒独立超时内异步执行，避免拖慢登录响应。
	if delivery.Email != "" {
		mailer, ok := config.otpMailer.(loginAlertMailer)
		if !ok {
			log.Print("login alert email unavailable")
			return
		}
		go func() {
			mailCtx, cancel := context.WithTimeout(context.WithoutCancel(ctx), 15*time.Second)
			defer cancel()
			if mailer.SendLoginAlert(mailCtx, delivery.Email, delivery.Message, session.IPAddress, session.UserAgent) != nil {
				log.Print("login alert email unavailable")
			}
		}()
	}
}

// readLoginHistory 在调用方已持锁的事务中读取该账号的历史设备指纹命中数与上次登录 IP。
func readLoginHistory(ctx context.Context, tx *sql.Tx, v LoginSession) (loginHistory, error) {
	var known int64
	var prior sql.NullString
	if err := tx.QueryRowContext(ctx, loginHistorySQL, sql.Named("user_id", v.UserID), sql.Named("device_fingerprint", v.DeviceFingerprint)).Scan(&known, &prior); err != nil {
		return loginHistory{}, errLoginHistoryUnavailable
	}
	return loginHistory{known > 0, prior.String}, nil
}

// RecordLoginAlert 根据用户通知偏好记录高优先级登录安全通知，并返回后续实时推送与邮件发送所需的投递信息。
func (s OracleSessions) RecordLoginAlert(ctx context.Context, v LoginSession) (LoginAlertDelivery, error) {
	var enabled, emailEnabled int64
	var email sql.NullString
	if err := s.DB.QueryRowContext(ctx, loginAlertSettingsSQL, sql.Named("user_id", v.UserID)).Scan(&enabled, &emailEnabled, &email); err != nil {
		if errors.Is(err, sql.ErrNoRows) {
			return LoginAlertDelivery{}, nil
		}
		return LoginAlertDelivery{}, errSessionStore
	}
	// 用户主动关闭登录提醒开关时跳过落库与一切外发渠道。
	if enabled == 0 {
		return LoginAlertDelivery{}, nil
	}
	metadata, err := json.Marshal(map[string]string{"session_id": v.SessionID, "device_info": v.DeviceInfo, "device_fingerprint": v.DeviceFingerprint, "ip_address": v.IPAddress, "user_agent": v.UserAgent})
	if err != nil {
		return LoginAlertDelivery{}, errSessionStore
	}
	device := v.DeviceInfo
	if device == "" {
		device = "unknown"
	}
	// 优先区分异地登录文案，否则按新设备登录文案生成通知内容。
	delivery := LoginAlertDelivery{Message: "你的账号刚刚通过新设备登录：" + device}
	title := loginAlertTitle
	if v.regionChanged {
		title = "异地登录提醒"
		delivery.Message = "你的账号刚刚在不同地区登录：" + device
	}
	if emailEnabled != 0 {
		delivery.Email = email.String
	}
	resourceType := "auth_session"
	stored, err := s.storeNotification(ctx, notificationInput{UserID: v.UserID, Type: "login_alert", Title: title, Message: delivery.Message, ResourceType: &resourceType, Priority: "high", MetadataJSON: string(metadata)})
	if err != nil {
		return LoginAlertDelivery{}, err
	}
	// 仅在通知存储结果标明允许站内推送时回填 NotificationID，触发上层 WebSocket 推送。
	if stored != nil && stored.PushEnabled {
		delivery.NotificationID = stored.ID
	}
	return delivery, nil
}
