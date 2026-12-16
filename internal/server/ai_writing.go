// ai_writing.go 负责 AI 写作助手草稿生成（writing_draft）的请求解析、历史消息一致性检查、
// 上下文窗口逆序裁剪、模型推理调用与助手消息持久化。
// 上游由 AI 会话接口触发，下游依赖 ai_user_provider_writing.go（用户自带模型优先/系统路由回退）与会话存储层。
// 关键不变量：仅允许 writing 用途且末条消息为 user、序号严格递增的会话触发生成；
// 历史消息按从新到旧在预算内贪心装入并还原时序，最终落库时以末条用户消息序号作乐观锁防并发重复回复。
package server

import (
	"context"
	"encoding/json"
	"errors"
	"github.com/Cthaat/NekoTribe/backend-go/internal/ai"
)

// errWritingContext 表示会话用途、消息序号、历史完整性或上下文预算不满足写作生成前置条件。
var errWritingContext = errors.New("writing context unavailable")

// errWritingUnavailable 表示模型路由、个人服务商、推理传输或上游输出异常导致写作服务暂不可用。
var errWritingUnavailable = errors.New("writing provider unavailable")

// writingSystem 约束写作助手仅输出可审阅草稿与修改建议，不得谎称已执行发布等外部副作用。
const writingSystem = "你是写作助手。根据用户提供的内容提供可审阅的草稿和修改建议；不要假装已发布或执行任何操作。"

// aiWritingStore 抽象写作生成流程所需的会话查询、历史拉取、写作技能选择与消息落库能力。
type aiWritingStore interface {
	readAIConversation(context.Context, int64, string, moderationPolicy) (conversationRecord, error)
	listAIRecentConversationMessages(context.Context, int64, string, moderationPolicy) ([]conversationHistoryMessage, error)
	selectAIWritingSkill(context.Context, int64, string, moderationPolicy, *string) (int64, error)
	appendAIAssistantMessage(context.Context, int64, string, assistantMessageInput, moderationPolicy) (conversationMessage, error)
}

// writingRequest 表示触发写作草稿生成的可选参数，包含显式技能 ID 与乐观锁期望序号。
type writingRequest struct {
	SkillID          *string
	ExpectedSequence int64
}

// parseWritingRequest 严格解析写作生成请求体：允许空体，或至多包含 skill_id="writing-draft"
// 与 expected_sequence 两个可选字段，拒绝超长载荷及未知/重复键。
func parseWritingRequest(raw []byte) (writingRequest, error) {
	var input writingRequest
	if len(raw) == 0 {
		return input, nil
	}
	if len(raw) > 4096 {
		return input, errConversationInvalid
	}
	data, valid := ai.DecodeScalarJSON(raw, 8)
	body, object := data.(map[string]interface{})
	if !valid || !object || len(body) > 2 || hasTooManyJSONMembers(raw, len(body)) {
		return input, errConversationInvalid
	}
	for key, value := range body {
		switch key {
		case "skill_id":
			skill, ok := value.(string)
			if !ok || skill != "writing-draft" {
				return writingRequest{}, errConversationInvalid
			}
			input.SkillID = &skill
		case "expected_sequence":
			sequence, ok := expectedAISequence(value)
			if !ok {
				return writingRequest{}, errConversationInvalid
			}
			input.ExpectedSequence = sequence
		default:
			return writingRequest{}, errConversationInvalid
		}
	}
	return input, nil
}

// generateAIWriting 执行单次 AI 写作回复生成：校验会话与历史链条完整性、选择技能及模型、
// 裁剪上下文窗口、扣减配额、调用上游推理并以乐观锁将助手消息持久化。
func generateAIWriting(ctx context.Context, store aiWritingStore, user int64, id string, policy moderationPolicy, config RefreshConfig, input writingRequest) (saved conversationMessage, runErr error) {
	if err := ctx.Err(); err != nil {
		return conversationMessage{}, errWritingUnavailable
	}
	conversation, err := store.readAIConversation(ctx, user, id, policy)
	if err != nil {
		return conversationMessage{}, err
	}
	messages, err := store.listAIRecentConversationMessages(ctx, user, id, policy)
	if err != nil {
		return conversationMessage{}, err
	}
	if conversation.Purpose != "writing" || len(messages) > 50 {
		return conversationMessage{}, errWritingContext
	}
	// 当客户端显式传入期望序号时，要求会话末条消息必须正好是该序号的用户消息，避免并发重复触发。
	if input.ExpectedSequence != 0 && (len(messages) == 0 || messages[len(messages)-1].SequenceNo != input.ExpectedSequence || messages[len(messages)-1].Role != "user") {
		return conversationMessage{}, errConversationConflict
	}
	if len(messages) == 0 {
		return conversationMessage{}, errWritingContext
	}
	// 逐条验证历史消息序号严格递增、角色限定为 user/assistant 且内容非空。
	var previous int64
	for _, message := range messages {
		if message.SequenceNo <= previous || (message.Role != "user" && message.Role != "assistant") || message.Content == "" {
			return conversationMessage{}, errWritingContext
		}
		previous = message.SequenceNo
	}
	last := messages[len(messages)-1]
	if last.Role != "user" {
		return conversationMessage{}, errWritingContext
	}
	skillGeneration, err := store.selectAIWritingSkill(ctx, user, id, policy, input.SkillID)
	if err != nil {
		return conversationMessage{}, err
	}
	selection, resolveCredential, err := writingSelection(ctx, store, user, config)
	if err != nil {
		return conversationMessage{}, errWritingUnavailable
	}
	if selection.ConfigurationRevision > 999999999999999 {
		return conversationMessage{}, errWritingContext
	}
	audit := newAIRunAudit("writing_draft", skillGeneration)
	audit.configRevision = selection.ConfigurationRevision
	if input.SkillID != nil {
		audit.skillSelection = "explicit"
	}
	defer func() {
		if runErr != nil {
			audit.finish(ctx, nil, runErr)
		} else {
			audit.finish(ctx, &saved, nil)
		}
	}()
	// 计算可用上下文字符预算（最高 16384，扣除输出预留、512 安全边际与系统提示词长度）。
	budget := selection.ContextWindowTokens - selection.MaxOutputTokens - 512
	if budget > 16384 {
		budget = 16384
	}
	budget -= int64(len(writingSystem))
	// 从最新消息逆序贪心装入历史上下文，优先保留最近轮次；若连末条用户消息都超出预算则报错。
	selected := make([]map[string]string, 0, len(messages)+1)
	for index := len(messages) - 1; index >= 0; index-- {
		message := messages[index]
		cost := int64(len(message.Content) + 16)
		if cost > budget {
			break
		}
		budget -= cost
		selected = append(selected, map[string]string{"role": message.Role, "content": message.Content})
	}
	if len(selected) == 0 {
		return conversationMessage{}, errWritingContext
	}
	// 原地反转切片恢复从早到晚的对话时间顺序，并在头部拼接系统提示词。
	for left, right := 0, len(selected)-1; left < right; left, right = left+1, right-1 {
		selected[left], selected[right] = selected[right], selected[left]
	}
	request := append([]map[string]string{{"role": "system", "content": writingSystem}}, selected...)
	encoded, err := json.Marshal(map[string]any{"messages": request})
	if err != nil {
		return conversationMessage{}, errWritingUnavailable
	}
	transport, err := ai.NewTransport(resolveCredential)
	if err != nil {
		return conversationMessage{}, errWritingUnavailable
	}
	defer transport.CloseIdleConnections()
	audit.stage = "quota"
	if err := requireAIModelQuota(ctx, config.AIModelQuotaLimiter, user, 1); err != nil {
		return conversationMessage{}, err
	}
	audit.stage = "inference"
	answer, err := transport.Infer(ctx, selection, encoded)
	// 仅接受正常结束、无工具调用且非空、不超过 64 KiB 的文本草稿输出。
	if err != nil || ctx.Err() != nil || answer.FinishReason != "stop" || len(answer.ToolCalls) != 0 || answer.Text == "" || len(answer.Text) > 65536 {
		return conversationMessage{}, errWritingUnavailable
	}
	audit.stage = "persist"
	return store.appendAIAssistantMessage(ctx, user, id, assistantMessageInput{Content: answer.Text, ExpectedSequence: last.SequenceNo, ModelID: selection.ProfileID, ModelVersion: selection.ModelVersion, ConfigRevision: selection.ConfigurationRevision, SkillGeneration: skillGeneration}, policy)
}
