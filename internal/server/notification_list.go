// notification_list.go 负责通知分页列表与单条通知详情的查询、反序列化、Actor 资料水合及 HTTP 响应输出。
// 核心流程：鉴权与会话续期 -> 解析分页/筛选参数 -> 单条窗口函数 SQL 同时取总数与当前页 -> 逐条水合触发者公开资料与头像 URL。
// 关键不变量：metadata 为合法 JSON 时保留原始字节以避免 Go 重编码破坏 UTF-16 代理对；所有查询严格限定在接收人 user_id 范围内。

package server

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"net/http"

	"github.com/Cthaat/NekoTribe/backend-go/internal/auth"
)

// NotificationItem 表示对外返回的通知实体；ActorID 仅用于服务端资料水合，metadataRaw 用于保真输出合法 JSON 元数据。
type NotificationItem struct {
	ID           int64       `json:"notification_id"`
	Type         string      `json:"type"`
	Title        string      `json:"title"`
	Message      string      `json:"message"`
	ResourceType *string     `json:"resource_type"`
	ResourceID   *int64      `json:"resource_id"`
	Priority     string      `json:"priority"`
	IsRead       int64       `json:"is_read"`
	ReadAt       *string     `json:"read_at"`
	DeletedAt    *string     `json:"deleted_at"`
	Actor        *PublicUser `json:"actor"`
	Metadata     any         `json:"metadata"`
	CreatedAt    string      `json:"created_at"`
	ActorID      *int64      `json:"-"`
	metadataRaw  json.RawMessage
}

// Preserve valid metadata JSON verbatim so JavaScript UTF-16 surrogate escapes
// survive a read-and-republish cycle through Go's UTF-8 string representation.
// MarshalJSON 在 metadataRaw 非空时覆盖 Metadata 字段以原样输出原始 JSON 文本，防止代理转义在二次编码中失真。
func (item NotificationItem) MarshalJSON() ([]byte, error) {
	type plain NotificationItem
	if len(item.metadataRaw) == 0 {
		return json.Marshal(plain(item))
	}
	return json.Marshal(struct {
		plain
		Metadata json.RawMessage `json:"metadata"`
	}{plain(item), item.metadataRaw})
}

// NotificationQuery 封装通知列表的分页、类型、未读过滤及回收站（已软删）筛选参数。
type NotificationQuery struct {
	Page                    SessionPage
	Type                    string
	UnreadOnly, ShowDeleted bool
}

// notificationListStore 定义按用户分页查询通知列表的仓储能力接口。
type notificationListStore interface {
	ListNotifications(context.Context, int64, NotificationQuery) ([]NotificationItem, int64, error)
}

// notificationScanner 统一抽象 *sql.Row 与 *sql.Rows 的 Scan 方法，复用行扫描逻辑。
type notificationScanner interface{ Scan(...any) error }

// scanNotification 将数据库行映射为 NotificationItem，支持在末尾追加额外扫描目标（如分页总数 total）。
func scanNotification(row notificationScanner, extra ...any) (NotificationItem, error) {
	var item NotificationItem
	var actor, resourceID, isRead sql.NullInt64
	var kind, title, message, resourceType, priority, metadata sql.NullString
	var readAt, deletedAt, createdAt sql.NullTime
	destinations := []any{&item.ID, &actor, &kind, &title, &message, &resourceType, &resourceID, &priority, &isRead, &readAt, &deletedAt, &metadata, &createdAt}
	if err := row.Scan(append(destinations, extra...)...); err != nil {
		return NotificationItem{}, err
	}
	item.ActorID = nullableInt(actor)
	item.Type, item.Title, item.Message = kind.String, title.String, message.String
	item.ResourceType, item.ResourceID = nullableString(resourceType), nullableInt(resourceID)
	item.Priority, item.IsRead = priority.String, isRead.Int64
	item.ReadAt, item.DeletedAt = profileDate(readAt), profileDate(deletedAt)
	if date := profileDate(createdAt); date != nil {
		item.CreatedAt = *date
	}
	if metadata.Valid && metadata.String != "" {
		// 合法 JSON 同时填充解析对象与原始字节；非 JSON 文本降级为字符串直接返回。
		if json.Unmarshal([]byte(metadata.String), &item.Metadata) != nil {
			item.Metadata = metadata.String
		} else {
			item.metadataRaw = json.RawMessage(metadata.String)
		}
	}
	return item, nil
}

// NotificationByID is scoped to the recipient and reuses the list mapping.
// 按接收人 user_id 与 notification_id 精确查询单条通知，通过 DBMS_LOB.SUBSTR 读取前 4000 字符元数据。
func (s OracleSessions) NotificationByID(ctx context.Context, user, id int64) (NotificationItem, bool, error) {
	const query = `SELECT notification_id,actor_id,type,title,message,resource_type,resource_id,priority,is_read,read_at,deleted_at,DBMS_LOB.SUBSTR(metadata_json,4000,1) AS metadata_json,created_at FROM n_notifications WHERE user_id=:user_id AND notification_id=:notification_id`
	item, err := scanNotification(s.DB.QueryRowContext(ctx, query, sql.Named("user_id", user), sql.Named("notification_id", id)))
	if errors.Is(err, sql.ErrNoRows) {
		return NotificationItem{}, false, nil
	}
	if err != nil {
		return NotificationItem{}, false, errSessionStore
	}
	return item, true, nil
}

// hydrateNotification 根据 ActorID 为通知填充触发者的公开资料，并按当前存储策略规范化其头像 URL。
func hydrateNotification(ctx context.Context, repository SessionRepository, viewer int64, item *NotificationItem, storage StorageURLPolicy) error {
	item.Actor = nil
	if item.ActorID == nil || *item.ActorID == 0 {
		return nil
	}
	profiles, ok := repository.(publicProfileStore)
	if !ok {
		return errSessionStore
	}
	actor, found, err := profiles.PublicProfile(ctx, viewer, *item.ActorID)
	if err != nil {
		return errSessionStore
	}
	// 触发者账号不存在或不可见时静默留空 Actor，不影响通知主体展示。
	if !found {
		return nil
	}
	actor.AvatarURL, err = normalizeAvatarURL(storage, actor.AvatarURL)
	if err != nil {
		return errSessionStore
	}
	item.Actor = &actor
	return nil
}

// parseNotificationQuery 从原始查询串解析分页及筛选参数，默认 type=all、unread_only=false、show_deleted=false。
func parseNotificationQuery(raw string) NotificationQuery {
	values := parseSessionQuery(raw)
	return NotificationQuery{Page: sessionPagination(values), Type: listQueryString(values, "type", "all"), UnreadOnly: listQueryString(values, "unread_only", "false") == "true", ShowDeleted: listQueryString(values, "show_deleted", "false") == "true"}
}

// notificationListSQL 构造单次查询总数与分页数据的 Oracle SQL 及绑定参数。
// 通过对 totals 子查询做 LEFT JOIN，即使当前页无命中行也会返回一行带 total 与 notification_id=0 的占位行，避免额外 COUNT 查询。
func notificationListSQL(user int64, q NotificationQuery) (string, []any) {
	where := "user_id=:user_id AND deleted_at IS NULL"
	if q.ShowDeleted {
		where = "user_id=:user_id AND deleted_at IS NOT NULL"
	}
	args := []any{sql.Named("user_id", user)}
	if q.Type != "" && q.Type != "all" {
		where += " AND type=:type"
		args = append(args, sql.Named("type", q.Type))
	}
	if q.UnreadOnly {
		where += " AND is_read=0"
	}
	page := `SELECT notification_id,actor_id,type,title,message,resource_type,resource_id,priority,
	  is_read,read_at,deleted_at,metadata_json,created_at,total
	FROM (
	WITH ranked AS (
	  SELECT notification_id, ROW_NUMBER() OVER (ORDER BY created_at DESC, notification_id DESC) AS rn
	  FROM n_notifications WHERE ` + where + `
	)
	SELECT NVL(n.notification_id,0) AS notification_id,n.actor_id,n.type,n.title,n.message,
	  n.resource_type,n.resource_id,n.priority,n.is_read,n.read_at,n.deleted_at,
	  DBMS_LOB.SUBSTR(n.metadata_json,4000,1) AS metadata_json,n.created_at,totals.total,page_rows.rn
	FROM (SELECT COUNT(*) AS total FROM ranked) totals
	LEFT JOIN ranked page_rows ON page_rows.rn BETWEEN :start_row AND :end_row
	LEFT JOIN n_notifications n ON n.notification_id = page_rows.notification_id
	) ORDER BY rn`
	return page, append(args, sql.Named("start_row", q.Page.Start), sql.Named("end_row", q.Page.End))
}

// ListNotifications 执行分页查询，过滤掉空页占位行（notification_id=0）并返回通知切片与总条数。
func (s OracleSessions) ListNotifications(ctx context.Context, user int64, q NotificationQuery) ([]NotificationItem, int64, error) {
	pageSQL, args := notificationListSQL(user, q)
	var total int64
	rows, err := s.DB.QueryContext(ctx, pageSQL, args...)
	if err != nil {
		return nil, 0, errSessionStore
	}
	items := make([]NotificationItem, 0)
	for rows.Next() {
		item, err := scanNotification(rows, &total)
		if err != nil {
			rows.Close()
			return nil, 0, errSessionStore
		}
		// 跳过 LEFT JOIN 在无匹配分页行时产生的 NVL(notification_id, 0) 占位记录。
		if item.ID != 0 {
			items = append(items, item)
		}
	}
	if rows.Err() != nil {
		rows.Close()
		return nil, 0, errSessionStore
	}
	if rows.Close() != nil {
		return nil, 0, errSessionStore
	}
	return items, total, nil
}

// listNotifications 处理获取当前用户通知列表的 HTTP 请求，返回带分页元信息（page/page_size/total/has_next）的 JSON 响应。
func listNotifications(w http.ResponseWriter, r *http.Request, codec *auth.TokenManager, repository SessionRepository, config RefreshConfig) {
	w.Header().Set("Cache-Control", "private, no-store")
	token := accessToken(r)
	if token == "" {
		respond(w, 401, 40101, "请先登录", nil)
		return
	}
	claims, err := codec.Verify(token, auth.Access)
	if err != nil {
		respond(w, 401, 40101, "Token无效或已过期", nil)
		return
	}
	if n, e := repository.Touch(r.Context(), claims); e != nil || n != 1 {
		respond(w, 401, 40101, "Token无效或已过期", nil)
		return
	}
	store, ok := repository.(notificationListStore)
	if !ok {
		respond(w, 500, 50001, "服务器内部错误", nil)
		return
	}
	query := parseNotificationQuery(r.URL.RawQuery)
	items, total, err := store.ListNotifications(r.Context(), claims.UserID, query)
	if err != nil {
		respond(w, 500, 50001, "服务器内部错误", nil)
		return
	}
	// 保证 JSON 序列化输出空数组 [] 而非 null。
	if items == nil {
		items = []NotificationItem{}
	}
	for i := range items {
		if hydrateNotification(r.Context(), repository, claims.UserID, &items[i], config.Storage) != nil {
			respond(w, 500, 50001, "服务器内部错误", nil)
			return
		}
	}
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	_ = json.NewEncoder(w).Encode(struct {
		Code    int                `json:"code"`
		Message string             `json:"message"`
		Data    []NotificationItem `json:"data"`
		Meta    any                `json:"meta"`
	}{200, "success", items, map[string]any{"page": query.Page.Page, "page_size": query.Page.PageSize, "total": total, "has_next": query.Page.End < float64(total)}})
}
