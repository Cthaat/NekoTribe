// direct_message_extras.go 负责私信扩展能力（引用回复、私聊附件、表情表态）的契约加载、请求解析与数据库锁校验。
// 核心流程：启动时反序列化扩展契约 -> 严格解析发送与表态载荷 -> 校验扩展表 schema 就绪、引用归属及私有聊天附件锁定。
// 关键不变量：纯附件消息正文以单空格落库并展示还原为空串；多附件加行锁前先排序防止死锁；仅允许合法 UTF-8 且在码元上限内的 emoji。
package server

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"slices"
	"strings"
	"unicode/utf16"
	"unicode/utf8"

	"github.com/Cthaat/NekoTribe/backend-go/contracts"
	"github.com/Cthaat/NekoTribe/backend-go/internal/ai"
)

// directMessageExtrasDefinition 描述私信扩展功能的数量/长度上限及契约 SQL 映射。
type directMessageExtrasDefinition struct {
	MaxMedia           int               `json:"max_media"`
	MaxContentBytes    int               `json:"max_content_bytes"`
	MaxEmojiBytes      int               `json:"max_emoji_bytes"`
	MaxEmojiUTF16Units int               `json:"max_emoji_utf16_units"`
	SQL                map[string]string `json:"sql"`
}

// directExtrasContract 在启动阶段加载并验证内嵌契约 JSON，配置异常直接中止进程启动。
var directExtrasContract = func() directMessageExtrasDefinition {
	var definition directMessageExtrasDefinition
	if json.Unmarshal(contracts.DirectMessageExtras, &definition) != nil || definition.MaxMedia < 1 || definition.MaxContentBytes < 1 || definition.MaxEmojiBytes < 1 || definition.MaxEmojiUTF16Units < 1 {
		panic("invalid direct message extras contract")
	}
	return definition
}()

// 私信扩展能力相关哨兵错误：扩展表未就绪、引用目标无效、附件不存在或不可用。
var (
	errDirectExtrasUnavailable = errors.New("direct message extras unavailable")
	errDirectReply             = errors.New("invalid direct message reply")
	errDirectAttachment        = errors.New("direct message attachment unavailable")
)

// parseDirectSend 严格解析发送私信 JSON，校验允许字段、无重复键、正文长度及去重附件列表；
// 正文与附件不能同时为空，否则返回 errConversationInvalid。
func parseDirectSend(raw []byte) (chatSendInput, error) {
	var input chatSendInput
	// 限制标量 JSON 解析深度并检测重复键，防止畸形载荷绕过校验。
	decoded, valid := ai.DecodeScalarJSON(raw, 6)
	body, object := decoded.(map[string]any)
	if !valid || !object || hasTooManyJSONMembers(raw, len(body)) {
		return input, errConversationInvalid
	}
	for key, value := range body {
		switch key {
		case "content":
			text, ok := value.(string)
			if !ok {
				return input, errConversationInvalid
			}
			// 按 JS 空白字符规则裁剪首尾空白并校验字节数上限。
			input.content = strings.TrimFunc(text, jsTrimSpace)
			if len(input.content) > directExtrasContract.MaxContentBytes {
				return input, errConversationInvalid
			}
		case "reply_to_message_id":
			if value == nil {
				continue
			}
			id, ok := chatSendID(value)
			if !ok {
				return input, errConversationInvalid
			}
			input.reply = &id
		case "media_ids":
			items, ok := value.([]any)
			if !ok || len(items) > directExtrasContract.MaxMedia {
				return input, errConversationInvalid
			}
			// 对附件 ID 做去重校验，重复携带同一媒体 ID 视为非法请求。
			seen := make(map[int64]bool, len(items))
			for _, rawID := range items {
				id, ok := chatSendID(rawID)
				if !ok || seen[id] {
					return input, errConversationInvalid
				}
				seen[id] = true
				input.media = append(input.media, id)
			}
		default:
			// 拒绝未在契约白名单中的额外字段。
			return input, errConversationInvalid
		}
	}
	if input.content == "" && len(input.media) == 0 {
		return input, errConversationInvalid
	}
	return input, nil
}

// parseDirectReaction 严格解析仅包含单个 emoji 字符串字段的表态请求体。
func parseDirectReaction(raw []byte) (string, error) {
	decoded, valid := ai.DecodeScalarJSON(raw, 4)
	body, object := decoded.(map[string]any)
	emoji, stringValue := body["emoji"].(string)
	if !valid || !object || len(body) != 1 || !stringValue || hasTooManyJSONMembers(raw, 1) {
		return "", errConversationInvalid
	}
	emoji = strings.TrimFunc(emoji, jsTrimSpace)
	if !validDirectEmoji(emoji) {
		return "", errConversationInvalid
	}
	return emoji, nil
}

// validDirectEmoji 同时校验 emoji 非空、合法 UTF-8、UTF-8 字节数与 UTF-16 码元上限（兼容前端与数据库列宽限制）。
func validDirectEmoji(value string) bool {
	return value != "" && utf8.ValidString(value) && len(value) <= directExtrasContract.MaxEmojiBytes && len(utf16.Encode([]rune(value))) <= directExtrasContract.MaxEmojiUTF16Units
}

// directVisibleContent 将纯附件消息写入 Oracle NOT NULL 字段时使用的单空格占位符还原为空串。
func directVisibleContent(content string) string {
	if content == " " {
		return ""
	}
	return content
}

// directExtrasConnection 申请独立数据库连接并验证私信扩展表 schema 目录就绪；
// 若扩展表未部署或校验失败，主动关闭连接并返回 errDirectExtrasUnavailable。
func (s OracleSessions) directExtrasConnection(ctx context.Context) (*sql.Conn, error) {
	conn, err := s.DB.Conn(ctx)
	if err != nil {
		return nil, errSessionStore
	}
	var catalog schemaCatalog
	if json.Unmarshal(contracts.DirectMessageExtrasSchemaCatalog, &catalog) != nil || validateFeatureSchema(ctx, conn, catalog, "direct-message-extras") != nil {
		_ = conn.Close()
		return nil, errDirectExtrasUnavailable
	}
	return conn, nil
}

// directExtrasAbsent 判断 ORA-00942（表或视图不存在）是否确实因当前 schema 未部署扩展表所致，
// 避免将跨用户权限不足或配置错误误判为可降级的旧版库结构。
func directExtrasAbsent(ctx context.Context, db interface {
	publicProfileQueryer
	schemaQueryer
}, probe string, err error) bool {
	if !oracleErrorCode(err, "ORA-00942") || !schemaOwnerMatches(ctx, db) {
		return false
	}
	var present int
	return errors.Is(db.QueryRowContext(ctx, directExtrasContract.SQL[probe]).Scan(&present), sql.ErrNoRows)
}

// directExtrasReadError 将私信扩展读取阶段遇到的私有媒体 schema 缺失转为 503 服务不可用，其余归类为存储错误。
func directExtrasReadError(err error) error {
	if err != nil && privateMediaSchemaMissing(err) {
		return errDirectExtrasUnavailable
	}
	return errSessionStore
}

// validateDirectReply 验证被引用的消息存在于目标私聊会话内且未删除。
func validateDirectReply(ctx context.Context, tx *sql.Tx, conversation int64, reply *int64) error {
	if reply == nil {
		return nil
	}
	var found int64
	err := tx.QueryRowContext(ctx, directExtrasContract.SQL["query_message"], sql.Named("conversation_id", conversation), sql.Named("message_id", *reply)).Scan(&found)
	if errors.Is(err, sql.ErrNoRows) {
		return errDirectReply
	}
	if err != nil || found != *reply {
		return errSessionStore
	}
	return nil
}

// lockDirectAttachments 对待绑定的聊天附件按升序逐行加锁，并校验其归属当前发送者、位于 chat 私有域且尚未被其他消息占用。
func lockDirectAttachments(ctx context.Context, tx *sql.Tx, actor int64, ids []int64) error {
	// 复制并按升序排序后再逐一加锁，保证并发发送多附件时加锁顺序全局一致以杜绝死锁。
	ordered := slices.Clone(ids)
	slices.Sort(ordered)
	for _, id := range ordered {
		media := sql.Named("media_id", id)
		var key sql.NullString
		err := tx.QueryRowContext(ctx, directExtrasContract.SQL["asset_lock"], media, sql.Named("user_id", actor)).Scan(&key)
		if errors.Is(err, sql.ErrNoRows) {
			return errDirectAttachment
		}
		if err != nil {
			return errSessionStore
		}
		// 校验媒体存储键必须属于 chat 私有命名空间，防止跨业务媒体越权挂载。
		if _, err := normalizePrivateMediaStorageKey(key.String, "chat"); err != nil {
			return errDirectAttachment
		}
		// 确认该媒体资产尚未被其他私信绑定。
		var allowed int
		err = tx.QueryRowContext(ctx, directExtrasContract.SQL["asset_free"], media).Scan(&allowed)
		if errors.Is(err, sql.ErrNoRows) || (err == nil && allowed != 1) {
			return errDirectAttachment
		}
		if err != nil {
			return errSessionStore
		}
	}
	return nil
}

// directAssetLinked 检查给定媒体 ID 是否已被私信附件表引用；旧版库缺少附件表时按未引用处理。
func directAssetLinked(ctx context.Context, db *sql.Tx, media sql.NamedArg) (bool, error) {
	var found int
	err := db.QueryRowContext(ctx, directExtrasContract.SQL["asset_is_linked"], media).Scan(&found)
	if errors.Is(err, sql.ErrNoRows) || directExtrasAbsent(ctx, db, "attachment_table_present", err) {
		return false, nil
	}
	if err != nil || found != 1 {
		return false, errSessionStore
	}
	return true, nil
}
