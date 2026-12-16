// 本文件编排知识问答会话的单轮完整执行流：读取会话与权限范围、按需挂载群知识文档运行态、
// 校验历史消息与乐观锁序列、选取技能并落盘运行审计、执行范围化检索推理与助手回复持久化。
// 关键不变量：所有数据库读取在模型推理前结束，不跨网络推理持有数据库事务。
package server

import (
	"context"
	"errors"
	"slices"
	"unicode/utf8"

	"github.com/Cthaat/NekoTribe/backend-go/internal/ai"
)

// errKnowledgeConversationContext 表示会话用途、消息状态或受限范围前提不满足知识问答要求。
var errKnowledgeConversationContext = errors.New("knowledge conversation context unavailable")

// knowledgeConversationStore 抽象知识问答会话所需的存储能力，组合通用知识检索/水合接口与会话消息读写操作。
type knowledgeConversationStore interface {
	knowledgeServiceStore
	readAIConversation(context.Context, int64, string, moderationPolicy) (conversationRecord, error)
	listAIRecentConversationMessages(context.Context, int64, string, moderationPolicy) ([]conversationHistoryMessage, error)
	selectAIKnowledgeSkill(context.Context, int64, string, moderationPolicy, *string) (int64, error)
	appendAIKnowledgeAssistantMessage(context.Context, int64, string, assistantMessageInput, []knowledgeCandidate, moderationPolicy) (conversationMessage, error)
}

// Store calls finish before inference; no database transaction spans the model request.
// generateKnowledgeConversationWithTransport 使用外部注入的模型传输层执行单轮知识会话生成，便于测试与配额包装复用。
// 返回 nil 消息与 nil 错误表示未检索到足够证据（不写入空助手回复）；失败时通过 defer 自动完成审计归档。
func generateKnowledgeConversationWithTransport(ctx context.Context, store knowledgeConversationStore, user int64, id string, policy moderationPolicy, selection ai.Selection, transport knowledgeTransport, input knowledgeSearchBody, configs ...RefreshConfig) (saved *conversationMessage, runErr error) {
	if err := ctx.Err(); err != nil {
		return nil, err
	}
	// 前置校验调用者 ID、模型角色与配置修订号边界，阻断非法内部调用。
	if user <= 0 || user > 9007199254740991 || selection.Role != "knowledge" || !aiProfileID.MatchString(selection.ProfileID) || selection.ConfigurationRevision < 1 || selection.ConfigurationRevision > 999999999999999 {
		return nil, errKnowledgeConversationContext
	}
	conversation, err := store.readAIConversation(ctx, user, id, policy)
	if err != nil {
		return nil, err
	}
	// 群范围会话且传入服务器配置时，绑定群知识文档审批与凭证运行态，供后续检索与推理门禁校验。
	if len(configs) > 0 && conversation.KnowledgeScope == knowledgeGroup && conversation.GroupID != nil {
		ctx, err = prepareKnowledgeDocumentRun(ctx, *conversation.GroupID, selection, configs[0].aiCredential)
		if err != nil {
			return nil, err
		}
	}
	messages, err := store.listAIRecentConversationMessages(ctx, user, id, policy)
	if err != nil {
		return nil, err
	}
	if conversation.Purpose != "knowledge" || len(messages) > 50 {
		return nil, errKnowledgeConversationContext
	}
	// 受限范围（个人/群）必须切换到隔离的作用域存储，禁止穿透访问公共或跨群证据。
	evidenceStore := knowledgeServiceStore(store)
	if conversation.KnowledgeScope.restricted() {
		scoped, ok := store.(scopedKnowledgeStore)
		if !ok {
			return nil, errKnowledgeConversationContext
		}
		evidenceStore = scoped.knowledgeStoreForConversation(conversation.access())
	}
	// 若客户端传入预期序号，校验最新消息序号与角色匹配，防止并发写入或重复提交。
	if input.ExpectedSequence != 0 && (len(messages) == 0 || messages[len(messages)-1].SequenceNo != input.ExpectedSequence || messages[len(messages)-1].Role != "user") {
		return nil, errConversationConflict
	}
	if len(messages) == 0 {
		return nil, errKnowledgeConversationContext
	}
	// 校验历史消息单调递增与编码有效性；若历史依赖群文档但当前未激活群文档运行态，则 fail-closed 拒绝。
	var previous int64
	for _, message := range messages {
		if message.SequenceNo <= previous || message.SequenceNo > 9999999999 || (message.Role != "user" && message.Role != "assistant") || message.Content == "" || !utf8.ValidString(message.Content) {
			return nil, errKnowledgeConversationContext
		}
		if currentKnowledgeDocumentRun(ctx) == nil && slices.ContainsFunc(message.KnowledgeDependencies, func(ref knowledgeCandidate) bool { return ref.Kind == knowledgeDocKind }) {
			return nil, errKnowledgeProvider
		}
		previous = message.SequenceNo
	}
	last := messages[len(messages)-1]
	if last.Role != "user" {
		return nil, errKnowledgeConversationContext
	}
	// 在审计开始前解析技能世代，以便记录显式/默认技能选择结果。
	skillGeneration, err := store.selectAIKnowledgeSkill(ctx, user, id, policy, input.SkillID)
	if err != nil {
		return nil, err
	}
	audit := newAIRunAudit("knowledge_answer", skillGeneration)
	audit.configRevision = selection.ConfigurationRevision
	if input.SkillID != nil {
		audit.skillSelection = "explicit"
	}
	defer func() { audit.finish(ctx, saved, runErr) }()
	if err = ctx.Err(); err != nil {
		return nil, err
	}
	var phrases []string
	if input.Phrase != nil {
		phrases = []string{*input.Phrase}
	}
	// 执行范围化知识检索、上下文裁剪、模型推理与引用解析。
	audit.stage = "evidence"
	result, selected, err := generateScopedKnowledgeWithHistory(ctx, evidenceStore, user, last.Content, selection, transport, messages, conversation.KnowledgeScope, phrases...)
	if err != nil {
		return nil, err
	}
	if err = ctx.Err(); err != nil {
		return nil, err
	}
	// 无可用证据时直接结束且不落盘助手消息。
	if result.Answer == nil {
		return nil, nil
	}
	// 持久化助手回答及其版本快照、模型元数据与依赖引用。
	audit.stage = "persist"
	message, err := store.appendAIKnowledgeAssistantMessage(ctx, user, id, assistantMessageInput{Content: *result.Answer, ExpectedSequence: last.SequenceNo, ModelID: selection.ProfileID, ModelVersion: selection.ModelVersion, ConfigRevision: selection.ConfigurationRevision, SkillGeneration: skillGeneration, ContextSnapshot: selected.Snapshot, KnowledgeDependencies: result.Dependencies}, result.Sources, policy)
	if err != nil {
		return nil, err
	}
	// 群文档模式下在返回前对文档审批状态及全部依赖做夹心复核，防止持久化并发窗口内文档被篡改或撤销授权。
	if run := currentKnowledgeDocumentRun(ctx); run != nil {
		if err := run.verify(ctx, nil); err != nil {
			return nil, err
		}
		rows, err := evidenceStore.hydrateKnowledgeSources(ctx, user, result.Dependencies)
		if err != nil {
			return nil, err
		}
		if len(rows) != len(result.Dependencies) || checkKnowledgeRows(result.Dependencies, rows) != nil {
			return nil, errKnowledgeSourceChanged
		}
		if err := run.verify(ctx, nil); err != nil {
			return nil, err
		}
	}
	return &message, nil
}

// The caller authenticates the user and obtains configuration from the server environment.
// generateKnowledgeConversation 为线上业务入口：加载模型路由与知识模型配置，
// 构建带配额限制（quotaKnowledgeTransport）的推理传输器后执行知识会话生成。
func generateKnowledgeConversation(ctx context.Context, store knowledgeConversationStore, user int64, id string, policy moderationPolicy, config RefreshConfig, input knowledgeSearchBody) (*conversationMessage, error) {
	router, err := config.modelRouter()
	if err != nil {
		return nil, errKnowledgeProvider
	}
	selection, err := router.Select("knowledge", nil)
	if err != nil {
		return nil, errKnowledgeProvider
	}
	transport, err := ai.NewTransport(config.aiCredential)
	if err != nil {
		return nil, errKnowledgeProvider
	}
	defer transport.CloseIdleConnections()
	return generateKnowledgeConversationWithTransport(ctx, store, user, id, policy, selection, quotaKnowledgeTransport{
		knowledgeTransport: transport, limiter: config.AIModelQuotaLimiter, actor: user,
	}, input, config)
}
