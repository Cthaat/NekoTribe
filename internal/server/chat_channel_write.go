// 文件职责：处理群组聊天频道的写操作（创建、局部更新、软删除）。
// 核心流程：解析 POST/PATCH/DELETE 路由与请求体 -> 事务内按群锁+成员角色锁校验管理员权限 ->
// 执行频道 DDL 级写操作并回读频道视图 -> 提交后针对删除或私密性变更广播未读失效事件。
// 关键不变量：所有写操作仅允许群组 owner/admin/moderator 执行，且必须在持锁后复检权限与频道存活状态。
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

// chatChannelChange 封装频道创建、局部更新或软删除的变更意图；指针字段 nil 表示 PATCH 未传该字段。
type chatChannelChange struct {
	create, remove bool
	name, category *string
	private        *bool
	kind           string
}

// chatChannelWriteStore 定义频道写操作的仓储接口。
type chatChannelWriteStore interface {
	WriteChatChannel(context.Context, int64, int64, chatChannelChange) (chatChannel, error)
}

// chatChannelWriteAccessSQL 校验目标频道有效且操作者具备该群组管理角色，同时反查所属 group_id。
const chatChannelWriteAccessSQL = `SELECT c.group_id FROM n_chat_channels c
JOIN n_groups g ON g.group_id=c.group_id AND g.is_active=1 AND g.is_deleted=0
JOIN n_group_members gm ON gm.group_id=c.group_id AND gm.user_id=:user_id
WHERE c.channel_id=:channel_id AND c.is_deleted=0 AND gm.status IN ('active','muted')
AND gm.role IN ('owner','admin','moderator')`

// insertChatChannelSQL 插入新频道，并将排序位 position 设为同群现有最大值加 10 以便后续插槽重排。
const insertChatChannelSQL = `INSERT INTO n_chat_channels
(channel_id,group_id,name,channel_type,category,position,is_private,created_by)
VALUES (:channel_id,:group_id,:name,:channel_type,:category,
(SELECT NVL(MAX(position),0)+10 FROM n_chat_channels WHERE group_id=:group_id),
:is_private,:user_id)`

// WriteChatChannel 在单事务内原子执行频道创建、属性更新或软删除。
// 参数 id 在 create=true 时为 group_id，否则为 channel_id；
// 事务提交后若频道被删除或私密属性翻转，会通知未读计数系统重新计算受影响成员的未读数。
func (s OracleSessions) WriteChatChannel(ctx context.Context, user, id int64, change chatChannelChange) (chatChannel, error) {
	var channel chatChannel
	tx, err := s.DB.BeginTx(ctx, nil)
	if err != nil {
		return channel, errSessionStore
	}
	defer tx.Rollback()
	userBind := sql.Named("user_id", user)
	channelBind := sql.Named("channel_id", id)
	group := id
	readGroup := func() error {
		return tx.QueryRowContext(ctx, chatChannelWriteAccessSQL, userBind, channelBind).Scan(&group)
	}
	// 非创建场景先预检频道归属与管理权限，拿到 group_id 后再统一按群锁串行化。
	if !change.create {
		if err := readGroup(); err != nil {
			return channel, chatChannelAccessError(err)
		}
	}
	groupBind := sql.Named("group_id", group)
	var owner, canManage int64
	if err := tx.QueryRowContext(ctx, lockChatGroupSQL, groupBind).Scan(&owner); err != nil {
		return channel, chatChannelAccessError(err)
	}
	// 锁定成员角色行，防止并发降权或移出群组后仍完成频道变更。
	err = tx.QueryRowContext(ctx, chatGroupMembershipSQL+" FOR UPDATE OF gm.role", userBind, groupBind).Scan(&canManage)
	if err != nil {
		return channel, chatChannelAccessError(err)
	}
	if canManage != 1 {
		return channel, errChatGroupForbidden
	}
	// 持锁后二次确认频道未被并发删除，避免向已删频道写入脏更新。
	if !change.create {
		if err := readGroup(); err != nil {
			return channel, chatChannelAccessError(err)
		}
	}

	var threaded bool
	if !change.remove {
		threaded, err = chatThreadColumn(ctx, tx)
		if err != nil {
			return channel, err
		}
	}
	// 仅在启用了未读变更发布器且更新了 is_private 时检查私密性是否实际发生翻转。
	privacyChanged := false
	if _, enabled := ctx.Value(unreadPublisherKey{}).(unreadChanges); enabled && !change.create && change.private != nil {
		var old int64
		if err := tx.QueryRowContext(ctx, `SELECT is_private FROM n_chat_channels WHERE channel_id=:channel_id`, channelBind).Scan(&old); err == nil {
			privacyChanged = (old != 0) != *change.private
		}
	}
	var query string
	var binds []any
	switch {
	case change.create:
		var channelID int64
		if err := tx.QueryRowContext(ctx, "SELECT seq_chat_channel_id.NEXTVAL FROM dual").Scan(&channelID); err != nil ||
			channelID < 1 || channelID > maxSocketID {
			return channel, errSessionStore
		}
		channelBind = sql.Named("channel_id", channelID)
		query = insertChatChannelSQL
		binds = []any{channelBind, groupBind, sql.Named("name", *change.name), sql.Named("channel_type", change.kind),
			sql.Named("category", *change.category), sql.Named("is_private", chatPrivateFlag(*change.private)), userBind}
	case change.remove:
		query = "UPDATE n_chat_channels SET is_deleted=1,updated_at=CURRENT_TIMESTAMP WHERE channel_id=:channel_id AND is_deleted=0"
		binds = []any{channelBind}
	default:
		// 按传入字段动态拼装 PATCH 子句；若未传任何可修改字段则跳过 UPDATE 直接回读。
		clauses := make([]string, 0, 4)
		if change.name != nil {
			clauses = append(clauses, "name=:name")
			binds = append(binds, sql.Named("name", *change.name))
		}
		if change.category != nil {
			clauses = append(clauses, "category=:category")
			binds = append(binds, sql.Named("category", *change.category))
		}
		if change.private != nil {
			clauses = append(clauses, "is_private=:is_private")
			binds = append(binds, sql.Named("is_private", chatPrivateFlag(*change.private)))
		}
		if len(clauses) != 0 {
			clauses = append(clauses, "updated_at=CURRENT_TIMESTAMP")
			query = "UPDATE n_chat_channels SET " + strings.Join(clauses, ",") + " WHERE channel_id=:channel_id AND is_deleted=0"
			binds = append(binds, channelBind)
		}
	}
	if query != "" {
		result, err := tx.ExecContext(ctx, query, binds...)
		if err != nil {
			return channel, errSessionStore
		}
		if rows, err := result.RowsAffected(); err != nil || rows != 1 {
			return channel, errSessionStore
		}
	}
	if !change.remove {
		// 使用与列表一致的查询投影回读最新频道状态，保证响应字段与话题可见性口径统一。
		view := threadViewer(ctx, user)
		query := chatThreadLegacyChannelSQL(chatChannelByIDSQL, threaded, view)
		channel, err = scanChatChannel(tx.QueryRowContext(ctx, query, view.binds(query, userBind, groupBind, channelBind)...))
		if err != nil {
			return chatChannel{}, errSessionStore
		}
	}
	if tx.Commit() != nil {
		return chatChannel{}, errSessionStore
	}
	// 删除频道仅影响该频道受众，私密性变更影响全群成员的可见未读汇总。
	if change.remove {
		s.unreadChannelChanged(ctx, id)
	} else if privacyChanged {
		s.unreadAudience(ctx, unreadGroupMembers, groupBind)
	}
	return channel, nil
}

// chatChannelAccessError 将“查询无记录”统一折叠为无权访问错误，避免向非成员泄露资源是否存在。
func chatChannelAccessError(err error) error {
	if errors.Is(err, sql.ErrNoRows) {
		return errChatGroupForbidden
	}
	return errSessionStore
}

// chatPrivateFlag 将布尔标记映射为 Oracle NUMBER(1) 存储值（1/0）。
func chatPrivateFlag(private bool) int64 {
	if private {
		return 1
	}
	return 0
}

// parseChatChannelChange 解析并校验创建（create=true）或局部更新频道的 JSON 请求体。
// 创建时所有核心字段强制填充默认值并校验；更新时仅校验客户端显式提供的字段。
func parseChatChannelChange(r *http.Request, create bool) (chatChannelChange, string) {
	change := chatChannelChange{create: create, kind: "text"}
	const maxBody = 1 << 20
	raw, err := io.ReadAll(io.LimitReader(r.Body, maxBody+1))
	if err != nil || len(raw) > maxBody {
		return change, "请求体格式错误"
	}
	var body map[string]any
	if json.Unmarshal(raw, &body) != nil || body == nil {
		return change, "请求体格式错误"
	}
	if value, supplied := body["name"]; supplied || create {
		name := strings.TrimSpace(chatChannelString(value, ""))
		if name == "" || len(name) > 100 {
			return change, "name 参数错误"
		}
		change.name = &name
	}
	if value, supplied := body["category"]; supplied || create {
		category := chatChannelString(value, "文字频道")
		if category == "" {
			category = "文字频道"
		}
		if len(category) > 50 {
			return change, "category 参数错误"
		}
		change.category = &category
	}
	if value, supplied := body["is_private"]; supplied || create {
		private := chatChannelBoolean(value)
		change.private = &private
	}
	if create {
		change.kind = chatChannelString(body["type"], "text")
		switch change.kind {
		case "text", "announcement", "voice", "video":
		default:
			return change, "type 参数错误"
		}
	}
	return change, ""
}

// chatChannelBoolean 宽松解析 JSON 布尔字段，兼容 bool、数值 1 以及 "true"/"yes"/"1" 字符串。
func chatChannelBoolean(value any) bool {
	switch value := value.(type) {
	case bool:
		return value
	case float64:
		return value == 1
	case string:
		return strings.EqualFold(value, "true") || strings.EqualFold(value, "yes") || value == "1"
	default:
		return false
	}
}

// chatChannelString 将 JSON 标量值转换为字符串，非标量或 nil 时回退到 fallback。
func chatChannelString(value any, fallback string) string {
	switch value := value.(type) {
	case string:
		return value
	case bool, float64:
		raw, _ := json.Marshal(value)
		return string(raw)
	default:
		return fallback
	}
}

// chatChannelWriteRoute 分发群组频道的创建（POST /groups/{id}/channels）、
// 更新（PATCH /channels/{id}）和删除（DELETE /channels/{id}）路由。
func chatChannelWriteRoute(w http.ResponseWriter, r *http.Request, codec *auth.TokenManager, repository SessionRepository) bool {
	path := r.URL.EscapedPath()
	var id string
	var matched bool
	switch r.Method {
	case http.MethodPost:
		if rest, ok := strings.CutPrefix(path, "/api/v2/chat/groups/"); ok {
			id, matched = strings.CutSuffix(rest, "/channels")
		}
	case http.MethodPatch, http.MethodDelete:
		id, matched = strings.CutPrefix(path, "/api/v2/chat/channels/")
	}
	if !matched || id == "" || strings.Contains(id, "/") {
		return false
	}
	user, target, ok := interactionIdentity(w, r, codec, repository, id)
	if !ok {
		return true
	}
	change := chatChannelChange{remove: true}
	if r.Method != http.MethodDelete {
		var message string
		change, message = parseChatChannelChange(r, r.Method == http.MethodPost)
		if message != "" {
			respond(w, 400, 40001, message, nil)
			return true
		}
	}
	store, ok := repository.(chatChannelWriteStore)
	if !ok {
		respond(w, 500, 50001, "服务器内部错误", nil)
		return true
	}
	channel, err := store.WriteChatChannel(r.Context(), user, target, change)
	switch {
	case errors.Is(err, errChatThreadUnavailable):
		respond(w, 503, 50301, "聊天暂不可用", nil)
	case errors.Is(err, errChatGroupForbidden):
		respond(w, 403, 40301, "需要群组管理权限", nil)
	case err != nil:
		respond(w, 500, 50001, "服务器内部错误", nil)
	case change.remove:
		respond(w, 200, 200, "chat channel deleted", nil)
	case change.create:
		respond(w, 200, 200, "chat channel created", channel)
	default:
		respond(w, 200, 200, "chat channel updated", channel)
	}
	return true
}
