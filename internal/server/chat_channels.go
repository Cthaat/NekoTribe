// 文件职责：提供群组聊天频道列表查询及首次访问时的默认频道懒初始化。
// 核心流程：校验群组成员身份 -> 检查现有频道数量并在为 0 时加群锁双检创建“公告板/综合讨论”默认频道 ->
// 按分类与位置排序查询当前成员可见频道、免打扰状态、未读数与最新消息摘要。
// 上下游交互：被 chat_channel_write.go 复用 scanChatChannel、chatChannelByIDSQL、lockChatGroupSQL 等基础定义，
// 并接入 chat_thread_legacy.go 以兼容话题模式下的未读与摘要过滤。
package server

import (
	"context"
	"database/sql"
	"errors"
	"net/http"
	"strings"

	"github.com/Cthaat/NekoTribe/backend-go/internal/auth"
)

// chatChannel 表示面向特定成员渲染的聊天频道视图，包含个人免打扰、未读数、管理权限与最新消息预览。
type chatChannel struct {
	ID          int64              `json:"channel_id"`
	GroupID     int64              `json:"group_id"`
	Name        string             `json:"name"`
	Type        string             `json:"type"`
	Category    string             `json:"category"`
	Position    int64              `json:"position"`
	Private     bool               `json:"is_private"`
	Muted       bool               `json:"is_muted_by_me"`
	UnreadCount int64              `json:"unread_count"`
	LastMessage *directLastMessage `json:"last_message"`
	CreatedAt   string             `json:"created_at"`
	UpdatedAt   string             `json:"updated_at"`
	CanManage   bool               `json:"can_manage"`
}

// chatChannelListStore 定义群组频道列表查询的仓储接口。
type chatChannelListStore interface {
	ListChatChannels(context.Context, int64, int64) ([]chatChannel, error)
}

// errChatGroupForbidden 表示用户非活跃群成员、群组不可用或无权访问私密频道。
var errChatGroupForbidden = errors.New("group chat inaccessible")

// chatGroupMembershipSQL 校验活跃群组内的成员身份，并返回是否具有管理权限（1/0）。
const chatGroupMembershipSQL = `SELECT CASE WHEN gm.role IN ('owner','admin','moderator') THEN 1 ELSE 0 END
FROM n_group_members gm JOIN n_groups g ON g.group_id=gm.group_id
WHERE gm.user_id=:user_id AND gm.group_id=:group_id AND gm.status IN ('active','muted')
AND g.is_active=1 AND g.is_deleted=0`

// countChatChannelsSQL 统计群组内未删除频道总数，用于判断是否需要懒初始化默认频道。
const countChatChannelsSQL = `SELECT COUNT(*) FROM n_chat_channels WHERE group_id=:group_id AND is_deleted=0`

// lockChatGroupSQL 锁定活跃群组行并返回群主 ID，作为所有群级写操作与频道初始化的串行化锚点。
const lockChatGroupSQL = `SELECT owner_id FROM n_groups
WHERE group_id=:group_id AND is_active=1 AND is_deleted=0 FOR UPDATE`

// insertDefaultChatChannelSQL 为空群组写入初始默认频道。
const insertDefaultChatChannelSQL = `INSERT INTO n_chat_channels
(channel_id,group_id,name,channel_type,category,position,created_by)
VALUES (seq_chat_channel_id.NEXTVAL,:group_id,:name,:channel_type,:category,:position,:created_by)`

// chatChannelsSelectSQL 组装频道列表与单频道回读共用的 SELECT 主干：
// 过滤非管理员不可见的私密频道，并关联个人静音表、已读表未读统计与最新消息预览。
const chatChannelsSelectSQL = `SELECT c.channel_id,c.group_id,c.name,c.channel_type,c.category,c.position,
c.is_private,c.created_at,c.updated_at,CASE WHEN cm.user_id IS NULL THEN 0 ELSE 1 END,
CASE WHEN gm.role IN ('owner','admin','moderator') THEN 1 ELSE 0 END,
(SELECT COUNT(*) FROM n_chat_messages m
 LEFT JOIN n_chat_channel_reads r ON r.channel_id=c.channel_id AND r.user_id=:user_id
 WHERE m.channel_id=c.channel_id AND m.is_deleted=0 AND m.message_id>NVL(r.last_read_message_id,0)),
lm.message_id,lm.content,COALESCE(lu.display_name,lu.username),lm.created_at
FROM n_chat_channels c
JOIN n_groups g ON g.group_id=c.group_id AND g.is_active=1 AND g.is_deleted=0
JOIN n_group_members gm ON gm.group_id=c.group_id AND gm.user_id=:user_id AND gm.status IN ('active','muted')
LEFT JOIN n_chat_channel_mutes cm ON cm.channel_id=c.channel_id AND cm.user_id=:user_id
LEFT JOIN n_chat_messages lm ON lm.message_id=c.last_message_id AND lm.channel_id=c.channel_id AND lm.is_deleted=0
LEFT JOIN n_users lu ON lu.user_id=lm.author_id
WHERE c.group_id=:group_id AND c.is_deleted=0 AND (c.is_private=0 OR gm.role IN ('owner','admin','moderator'))`

// listChatChannelsSQL 按分类、位置、创建时间和 ID 稳定排序返回群组频道列表。
const listChatChannelsSQL = chatChannelsSelectSQL + `
ORDER BY c.category ASC,c.position ASC,c.created_at ASC,c.channel_id ASC`

// chatChannelByIDSQL 按 channel_id 精确定位单个频道，供频道创建/更新后回读使用。
const chatChannelByIDSQL = chatChannelsSelectSQL + ` AND c.channel_id=:channel_id`

// scanChatChannel 将单行查询结果扫描为 chatChannel，校验合法频道类型并补全默认分类与最新消息预览。
func scanChatChannel(row notificationScanner) (chatChannel, error) {
	var channel chatChannel
	var category, preview, author sql.NullString
	var private, muted, canManage int64
	var lastID sql.NullInt64
	var created, updated, lastAt sql.NullTime
	err := row.Scan(&channel.ID, &channel.GroupID, &channel.Name, &channel.Type, &category, &channel.Position,
		&private, &created, &updated, &muted, &canManage, &channel.UnreadCount, &lastID, &preview, &author, &lastAt)
	if err != nil {
		return chatChannel{}, err
	}
	switch channel.Type {
	case "text", "announcement", "voice", "video":
	default:
		return chatChannel{}, errSessionStore
	}
	channel.Category = "文字频道"
	if category.Valid {
		channel.Category = category.String
	}
	channel.Private, channel.Muted, channel.CanManage = private == 1, muted == 1, canManage == 1
	if date := profileDate(created); date != nil {
		channel.CreatedAt = *date
	}
	if date := profileDate(updated); date != nil {
		channel.UpdatedAt = *date
	}
	if lastID.Valid && lastID.Int64 > 0 {
		channel.LastMessage = &directLastMessage{ID: lastID.Int64, Content: preview.String, AuthorName: author.String}
		if date := profileDate(lastAt); date != nil {
			channel.LastMessage.CreatedAt = *date
		}
	}
	return channel, nil
}

// ListChatChannels 查询用户在目标群组下所有可见频道。
// 若群组尚无任何未删除频道，则在群行锁保护下执行双检并懒创建默认频道（以群主为创建人），
// 避免多请求并发进入新群时重复初始化。
func (s OracleSessions) ListChatChannels(ctx context.Context, user, group int64) ([]chatChannel, error) {
	tx, err := s.DB.BeginTx(ctx, nil)
	if err != nil {
		return nil, errSessionStore
	}
	defer tx.Rollback()
	userBind, groupBind := sql.Named("user_id", user), sql.Named("group_id", group)
	var canManage, total int64
	readMembership := func() error {
		err := tx.QueryRowContext(ctx, chatGroupMembershipSQL, userBind, groupBind).Scan(&canManage)
		if errors.Is(err, sql.ErrNoRows) {
			return errChatGroupForbidden
		}
		if err != nil {
			return errSessionStore
		}
		return nil
	}
	if err := readMembership(); err != nil {
		return nil, err
	}
	if err := tx.QueryRowContext(ctx, countChatChannelsSQL, groupBind).Scan(&total); err != nil {
		return nil, errSessionStore
	}
	threaded, err := chatThreadColumn(ctx, tx)
	if err != nil {
		return nil, err
	}
	// 无锁预检发现频道数为 0 时，再获取群锁并重检成员资格与频道数，确保并发下仅初始化一次。
	if total == 0 {
		var owner int64
		err := tx.QueryRowContext(ctx, lockChatGroupSQL, groupBind).Scan(&owner)
		if errors.Is(err, sql.ErrNoRows) {
			return nil, errChatGroupForbidden
		}
		if err != nil {
			return nil, errSessionStore
		}
		if err := readMembership(); err != nil {
			return nil, err
		}
		if err := tx.QueryRowContext(ctx, countChatChannelsSQL, groupBind).Scan(&total); err != nil {
			return nil, errSessionStore
		}
		if total == 0 {
			for _, item := range []struct {
				name, kind, category string
				position             int64
			}{{"公告板", "announcement", "公告", 10}, {"综合讨论", "text", "文字频道", 20}} {
				result, err := tx.ExecContext(ctx, insertDefaultChatChannelSQL, groupBind, sql.Named("name", item.name),
					sql.Named("channel_type", item.kind), sql.Named("category", item.category),
					sql.Named("position", item.position), sql.Named("created_by", owner))
				if err != nil {
					return nil, errSessionStore
				}
				if n, err := result.RowsAffected(); err != nil || n != 1 {
					return nil, errSessionStore
				}
			}
		}
	}
	view := threadViewer(ctx, user)
	query := chatThreadLegacyChannelSQL(listChatChannelsSQL, threaded, view)
	rows, err := tx.QueryContext(ctx, query, view.binds(query, userBind, groupBind)...)
	if err != nil {
		return nil, errSessionStore
	}
	defer rows.Close()
	items := make([]chatChannel, 0)
	for rows.Next() {
		channel, err := scanChatChannel(rows)
		if err != nil {
			return nil, errSessionStore
		}
		items = append(items, channel)
	}
	if rows.Err() != nil || rows.Close() != nil {
		return nil, errSessionStore
	}
	// 若查询结果为空（例如仅剩私密频道或期间被移出群组），复检成员资格以区分“空列表”与“403 无权访问”。
	if len(items) == 0 {
		if err := readMembership(); err != nil {
			return nil, err
		}
	}
	if tx.Commit() != nil {
		return nil, errSessionStore
	}
	return items, nil
}

// chatChannelsRoute 处理 GET /api/v2/chat/groups/{group_id}/channels 请求，返回成员可见频道列表。
func chatChannelsRoute(w http.ResponseWriter, r *http.Request, codec *auth.TokenManager, repository SessionRepository) bool {
	if r.Method != http.MethodGet {
		return false
	}
	path, ok := strings.CutPrefix(r.URL.EscapedPath(), "/api/v2/chat/groups/")
	if !ok {
		return false
	}
	id, ok := strings.CutSuffix(path, "/channels")
	if !ok || id == "" || strings.Contains(id, "/") {
		return false
	}
	user, group, ok := interactionIdentity(w, r, codec, repository, id)
	if !ok {
		return true
	}
	store, ok := repository.(chatChannelListStore)
	if !ok {
		respond(w, 500, 50001, "服务器内部错误", nil)
		return true
	}
	items, err := store.ListChatChannels(r.Context(), user, group)
	switch {
	case errors.Is(err, errChatThreadUnavailable):
		respond(w, 503, 50301, "聊天暂不可用", nil)
	case errors.Is(err, errChatGroupForbidden):
		respond(w, 403, 40301, "无权访问该群组聊天", nil)
	case err != nil:
		respond(w, 500, 50001, "服务器内部错误", nil)
	default:
		if items == nil {
			items = []chatChannel{}
		}
		respond(w, 200, 200, "success", items)
	}
	return true
}
