// notification_store.go 负责服务端可信业务逻辑生成的新通知落库与投递偏好判定。
// 核心流程：过滤无效接收人或自触发通知 -> 查询活跃状态、全局推送开关与按类型通知偏好 -> 申请序列号写入 n_notifications -> 触发未读计数同步。
// 关键不变量：类型偏好关闭时不落库；全局推送开关仅决定是否实时推送，不影响站内信存储。

package server

import (
	"context"
	"database/sql"
	"errors"
)

// notificationDeliverySQL 查询活跃接收人的全局推送偏好与指定通知类型开关（无自定义配置时默认均为 1）。
const notificationDeliverySQL = `SELECT NVL(us.push_notification_enabled,1),NVL(np.is_enabled,1) FROM n_users u LEFT JOIN n_user_settings us ON us.user_id=u.user_id LEFT JOIN n_notification_preferences np ON np.user_id=u.user_id AND np.notification_type=:notification_type WHERE u.user_id=:user_id AND u.is_active=1`

// insertNotificationSQL 向 n_notifications 写入新通知记录。
const insertNotificationSQL = `INSERT INTO n_notifications (notification_id,user_id,actor_id,type,title,message,resource_type,resource_id,priority,metadata_json) VALUES (:notification_id,:user_id,:actor_id,:type,:title,:message,:resource_type,:resource_id,:priority,:metadata_json)`

// notificationInput is built by trusted business logic, never directly from a client.
// notificationInput 描述由可信业务层组装的待入库通知字段集合。
type notificationInput struct {
	UserID                 int64
	ActorID                *int64
	Type, Title, Message   string
	ResourceType           *string
	ResourceID             *int64
	Priority, MetadataJSON string
}

// notificationStored 返回新写入通知的主键 ID 及接收人是否启用实时推送的标志。
type notificationStored struct {
	ID          int64
	PushEnabled bool
}

// Store after checking the recipient's type preference; global push preference
// controls delivery, not storage. A nil result means no notification is due.
// storeNotification 在 Oracle 中执行偏好校验与通知插入，成功落库后调用 unreadCommitted 通知未读计数同步。
func (s OracleSessions) storeNotification(ctx context.Context, v notificationInput) (*notificationStored, error) {
	return storeNotificationWith(ctx, s.DB, func(ctx context.Context, query string, args ...any) error {
		count, err := s.execute(ctx, query, args...)
		if err == nil && count > 0 {
			unreadCommitted(ctx, v.UserID)
		}
		return err
	}, v)
}

// notificationQueryer 抽象单行查询能力，便于在事务或单元测试中注入不同执行器。
type notificationQueryer interface {
	QueryRowContext(context.Context, string, ...any) *sql.Row
}

// storeNotificationWith 执行通用的通知落库逻辑：过滤自触发与停用/拒收用户，分配序列 ID 并调用 insert 回调。
func storeNotificationWith(ctx context.Context, query notificationQueryer, insert func(context.Context, string, ...any) error, v notificationInput) (*notificationStored, error) {
	// 忽略非法目标用户以及用户对自己触发的通知。
	if v.UserID <= 0 || v.ActorID != nil && *v.ActorID == v.UserID {
		return nil, nil
	}
	var pushEnabled, typeEnabled int64
	err := query.QueryRowContext(ctx, notificationDeliverySQL, sql.Named("notification_type", v.Type), sql.Named("user_id", v.UserID)).Scan(&pushEnabled, &typeEnabled)
	// 用户不存在或处于非活跃状态时不产生通知。
	if errors.Is(err, sql.ErrNoRows) {
		return nil, nil
	}
	if err != nil {
		return nil, errSessionStore
	}
	// 接收人显式关闭了该类通知时跳过存储。
	if typeEnabled == 0 {
		return nil, nil
	}
	var id int64
	if err = query.QueryRowContext(ctx, `SELECT seq_notification_id.NEXTVAL FROM dual`).Scan(&id); err != nil {
		return nil, errSessionStore
	}
	err = insert(ctx, insertNotificationSQL,
		sql.Named("notification_id", id), sql.Named("user_id", v.UserID), sql.Named("actor_id", v.ActorID),
		sql.Named("type", v.Type), sql.Named("title", v.Title), sql.Named("message", v.Message),
		sql.Named("resource_type", v.ResourceType), sql.Named("resource_id", v.ResourceID),
		sql.Named("priority", v.Priority), sql.Named("metadata_json", v.MetadataJSON))
	if err != nil {
		return nil, err
	}
	return &notificationStored{ID: id, PushEnabled: pushEnabled != 0}, nil
}
