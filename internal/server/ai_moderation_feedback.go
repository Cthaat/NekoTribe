// ai_moderation_feedback.go 负责 AI 审核建议的人工评分反馈（解析、读取与事务持久化）。
// 核心流程：锁定审核会话归属 -> 校验审核权限与目标消息是否为未过期的有效建议 -> 写入反馈评分 ->
// 提交前二次复核权限与建议快照一致性，防止针对已漂移内容或已撤销权限的审核建议污染质量统计。
package server

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"slices"

	"github.com/Cthaat/NekoTribe/backend-go/contracts"
	"github.com/Cthaat/NekoTribe/backend-go/internal/ai"
)

// feedbackContract 定义审核反馈的契约结构，包含合法评分枚举和表校验/读写 SQL。
type feedbackContract struct {
	Ratings []string
	Queries struct{ Schema, Lock, Message, Read, Save string }
}

// moderationFeedbackContract 在启动期反序列化嵌入的审核反馈契约，解析失败直接 panic。
var moderationFeedbackContract = func() feedbackContract {
	var contract feedbackContract
	if json.Unmarshal(contracts.AIModerationFeedback, &contract) != nil {
		panic("invalid moderation feedback contract")
	}
	return contract
}()

// moderationFeedbackReceipt 表示反馈保存成功后返回给调用方的回执。
type moderationFeedbackReceipt struct {
	MessageID string `json:"message_id"`
	Rating    string `json:"rating"`
}

// moderationFeedbackStore 抽象审核反馈的持久化接口。
type moderationFeedbackStore interface {
	saveModerationFeedback(context.Context, int64, string, string, string, moderationPolicy) (moderationFeedbackReceipt, error)
}

// parseModerationRating 严格校验仅含单个 rating 字段的 JSON 请求体，并确认评分属于契约白名单。
func parseModerationRating(body []byte) (string, bool) {
	value, valid := ai.DecodeScalarJSON(body, 1)
	data, _ := value.(map[string]interface{})
	rating, _ := data["rating"].(string)
	return rating, valid && len(data) == 1 && !hasTooManyJSONMembers(body, 1) &&
		slices.Contains(moderationFeedbackContract.Ratings, rating)
}

// feedbackTablePresent 检测当前数据库是否已创建 N_AI_MODERATION_FEEDBACK 表。
func feedbackTablePresent(ctx context.Context, tx *sql.Tx) (bool, error) {
	var name string
	err := tx.QueryRowContext(ctx, moderationFeedbackContract.Queries.Schema).Scan(&name)
	if errors.Is(err, sql.ErrNoRows) {
		return false, nil
	}
	if err != nil || name != "N_AI_MODERATION_FEEDBACK" {
		return false, errConversationSchema
	}
	return true, nil
}

// readModerationRating 查询单条审核建议消息已记录的评分；未评分返回空字符串。
func readModerationRating(ctx context.Context, tx *sql.Tx, messageID string) (string, error) {
	var rating string
	err := tx.QueryRowContext(ctx, moderationFeedbackContract.Queries.Read, sql.Named("message_id", messageID)).Scan(&rating)
	if errors.Is(err, sql.ErrNoRows) {
		return "", nil
	}
	if err != nil || !slices.Contains(moderationFeedbackContract.Ratings, rating) {
		return "", errConversationSchema
	}
	return rating, nil
}

// saveModerationFeedback 在单连接事务中写入审核建议评分，并通过行锁与提交前复核确保权限与快照有效。
func (s OracleSessions) saveModerationFeedback(ctx context.Context, actor int64, id, messageID, rating string, policy moderationPolicy) (receipt moderationFeedbackReceipt, err error) {
	if !conversationUUID.MatchString(id) || !conversationUUID.MatchString(messageID) {
		return receipt, errConversationNotFound
	}
	if !slices.Contains(moderationFeedbackContract.Ratings, rating) {
		return receipt, errConversationInvalid
	}
	conn, err := s.DB.Conn(ctx)
	if err != nil {
		return receipt, errConversationSchema
	}
	// 将连接关闭失败或底层存储错误统一映射为 schema 不可用，避免暴露底层驱动异常。
	defer func() {
		if conn.Close() != nil || errors.Is(err, errSessionStore) {
			err = errConversationSchema
		}
	}()
	if verifyConversationSchema(ctx, conn) != nil {
		return receipt, errConversationSchema
	}
	tx, err := conn.BeginTx(ctx, nil)
	if err != nil {
		return receipt, errConversationSchema
	}
	defer func() {
		if rollback := tx.Rollback(); rollback != nil && !errors.Is(rollback, sql.ErrTxDone) {
			err = errConversationSchema
		}
	}()
	// 锁定归属于当前审核员的会话行，串行化同一会话内的状态变更与反馈写入。
	var locked string
	err = tx.QueryRowContext(ctx, moderationFeedbackContract.Queries.Lock,
		sql.Named("conversation_id", id), sql.Named("owner_user_id", actor)).Scan(&locked)
	if errors.Is(err, sql.ErrNoRows) {
		return receipt, errConversationNotFound
	}
	if err != nil || locked != id {
		return receipt, errConversationSchema
	}
	scope := conversationInput{Purpose: "moderation"}
	if err = authorizeConversation(ctx, tx, actor, scope, policy); err != nil {
		return receipt, err
	}
	var content string
	err = tx.QueryRowContext(ctx, moderationFeedbackContract.Queries.Message,
		sql.Named("conversation_id", id), sql.Named("message_id", messageID)).Scan(&content)
	if errors.Is(err, sql.ErrNoRows) {
		return receipt, errConversationNotFound
	}
	if err != nil {
		return receipt, errConversationSchema
	}
	advice := decodeModerationAdvice(content)
	if advice == nil {
		return receipt, errConversationConflict
	}
	// 校验建议快照仍与最新内容及条款一致，并以 lockTerms=true 锁定条款权威行防止并发更新。
	if _, err = currentModerationAdvice(ctx, tx, actor, advice, true); err != nil {
		return receipt, err
	}
	if present, err := feedbackTablePresent(ctx, tx); err != nil || !present {
		return receipt, errConversationSchema
	}
	saved, err := tx.ExecContext(ctx, moderationFeedbackContract.Queries.Save,
		sql.Named("message_id", messageID), sql.Named("rating", rating))
	if err != nil {
		return receipt, errConversationSchema
	}
	// 仅允许影响 0 行（相同评分幂等）或 1 行（新增/更新）。
	if count, err := saved.RowsAffected(); err != nil || (count != 0 && count != 1) {
		return receipt, errConversationSchema
	}
	// 提交前再次复核审核权限与目标快照一致性，消除写入窗口内的 TOCTOU 竞争。
	if err = authorizeConversation(ctx, tx, actor, scope, policy); err != nil {
		return receipt, err
	}
	if _, err = currentModerationAdvice(ctx, tx, actor, advice, false); err != nil {
		return receipt, err
	}
	if tx.Commit() != nil {
		return receipt, errConversationSchema
	}
	return moderationFeedbackReceipt{MessageID: messageID, Rating: rating}, nil
}
