// 本文件负责计算用户在线状态快照并通过 Redis Pub/Sub（频道 ws:presence）广播状态变更事件。
// 在线判定遵循 90 秒活跃会话窗口，且严格尊重用户隐私开关 show_online_status（隐藏态不暴露 last_seen_at）。
package server

import (
	"context"
	"database/sql"
	"encoding/json"
	"time"
)

// userPresence 表示用户在线状态对外事件载荷；隐藏在线状态时 LastSeenAt 恒为 nil。
type userPresence struct {
	UserID       int64   `json:"user_id"`
	OnlineStatus string  `json:"online_status"`
	LastSeenAt   *string `json:"last_seen_at"`
}

// presencePublisher 定义向实时网关广播用户在线状态变更的抽象接口。
type presencePublisher interface {
	PublishPresence(context.Context, userPresence) error
}

// UserPresence 结合用户隐私设置与未吊销认证会话的最近访问时间计算在线状态：
// show_online_status != 1 返回 hidden 且不填充 LastSeenAt；否则 90 秒内有活跃会话视为 online，反之 offline。
func (s OracleSessions) UserPresence(ctx context.Context, user int64) (userPresence, error) {
	result := userPresence{UserID: user, OnlineStatus: "offline"}
	const query = `SELECT NVL(us.show_online_status,1), (SELECT MAX(s.last_accessed_at) FROM n_auth_sessions s WHERE s.user_id=u.user_id AND s.revoked_at IS NULL), CASE WHEN NVL(us.show_online_status,1)<>1 THEN 'hidden' WHEN EXISTS (SELECT 1 FROM n_auth_sessions s WHERE s.user_id=u.user_id AND s.revoked_at IS NULL AND s.last_accessed_at >= CURRENT_TIMESTAMP - NUMTODSINTERVAL(90,'SECOND')) THEN 'online' ELSE 'offline' END FROM n_users u LEFT JOIN n_user_settings us ON us.user_id=u.user_id WHERE u.user_id=:user_id`
	var visible sql.NullFloat64
	var lastSeen sql.NullTime
	var status sql.NullString
	err := s.DB.QueryRowContext(ctx, query, sql.Named("user_id", user)).Scan(&visible, &lastSeen, &status)
	if err == sql.ErrNoRows {
		return result, nil
	}
	if err != nil {
		return userPresence{}, errSessionStore
	}
	if status.String != "hidden" && status.String != "online" && status.String != "offline" {
		return userPresence{}, errSessionStore
	}
	result.OnlineStatus = status.String
	// 双重守卫隐私配置：即使 SQL 衍生列意外偏移，非显式开启展示时也强制归为 hidden。
	if !visible.Valid || visible.Float64 != 1 {
		result.OnlineStatus = "hidden"
	}
	if visible.Valid && visible.Float64 == 1 && status.String != "hidden" {
		result.LastSeenAt = profileDate(lastSeen)
	}
	return result, nil
}

// buildPresenceEvent 校验字段合法性与安全整数边界后封装 presence_update 广播 JSON；
// 当状态为 hidden 时强制清空 LastSeenAt，避免下游消费者泄露用户最后在线时间。
func buildPresenceEvent(presence userPresence, serverID string, timestamp int64) ([]byte, error) {
	if serverID == "" || presence.UserID <= 0 || presence.UserID > 9007199254740991 {
		return nil, errNotificationEvent
	}
	if presence.OnlineStatus != "online" && presence.OnlineStatus != "offline" && presence.OnlineStatus != "hidden" {
		return nil, errNotificationEvent
	}
	if presence.OnlineStatus == "hidden" {
		presence.LastSeenAt = nil
	}
	if timestamp < 0 || timestamp > 9007199254740991 {
		return nil, errNotificationEvent
	}
	payload, err := json.Marshal(struct {
		Type string `json:"type"`
		Data struct {
			userPresence
			ServerID string `json:"server_id"`
		} `json:"data"`
		Timestamp int64 `json:"timestamp"`
	}{Type: "presence_update", Data: struct {
		userPresence
		ServerID string `json:"server_id"`
	}{presence, serverID}, Timestamp: timestamp})
	if err != nil {
		return nil, errNotificationEvent
	}
	return payload, nil
}

// PublishPresence 以 1.5 秒短超时向 Redis 的 ws:presence 频道发布在线状态变更事件。
func (p *UserEventPublisher) PublishPresence(ctx context.Context, presence userPresence) error {
	if p == nil || p.client == nil || p.clock == nil || ctx.Err() != nil {
		return errNotificationEvent
	}
	payload, err := buildPresenceEvent(presence, p.serverID, p.clock().UnixMilli())
	if err != nil {
		return err
	}
	ctx, cancel := context.WithTimeout(ctx, 1500*time.Millisecond)
	defer cancel()
	if p.client.Publish(ctx, "ws:presence", payload).Err() != nil {
		return errNotificationEvent
	}
	return nil
}
