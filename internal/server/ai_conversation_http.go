// AI 会话（/api/v2/ai/conversations）的 HTTP 路由分发与参数校验层。
// 统一承接会话 CRUD、消息分页/追加、写作/知识/群运营/审核建议生成以及审核反馈写入，
// 并处理身份鉴权、SSE 流式响应包装、群知识文档会话注入以及领域错误到 HTTP 状态码的映射。
package server

import (
	"context"
	"encoding/json"
	"errors"
	"github.com/Cthaat/NekoTribe/backend-go/internal/ai"
	"github.com/Cthaat/NekoTribe/backend-go/internal/auth"
	"io"
	"math"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"unicode/utf8"
)

// aiConversationStore 定义 AI 会话核心持久化接口，由 OracleSessions 等仓储实现。
type aiConversationStore interface {
	createAIConversation(context.Context, int64, conversationInput, moderationPolicy) (conversationRecord, error)
	readAIConversation(context.Context, int64, string, moderationPolicy) (conversationRecord, error)
	deleteAIConversation(context.Context, int64, string, moderationPolicy) error
	appendAIUserMessage(context.Context, int64, string, string, moderationPolicy) (conversationMessage, error)
	listAIConversationMessages(context.Context, int64, string, int64, int64, int64, moderationPolicy) ([]conversationHistoryMessage, error)
	listAIConversations(context.Context, int64, string, int, string, *int64, string, knowledgeScope, moderationPolicy) (conversationPage, error)
}

// aiDecimal 匹配无前导零的非负十进制整数，用于严格校验路径与查询中的数字参数。
var aiDecimal = regexp.MustCompile(`^(0|[1-9][0-9]*)$`)

// aiConversationPrefix 为所有 AI 会话相关 API 的统一路径前缀。
const aiConversationPrefix = "/api/v2/ai/conversations"

// aiConversationRoute 匹配并分发 /api/v2/ai/conversations 及其子路径请求；
// 返回 true 表示请求已被本路由接管并写回响应，false 表示交由后续路由继续匹配。
func aiConversationRoute(w http.ResponseWriter, r *http.Request, codec *auth.TokenManager, repository SessionRepository, config RefreshConfig) bool {
	// 先检查是否命中 AI 可用性探测子路由。
	if aiAvailabilityRoute(w, r, codec, repository, config) {
		return true
	}
	const prefix = aiConversationPrefix
	path := r.URL.EscapedPath()
	if path != prefix && !strings.HasPrefix(path, prefix+"/") {
		return false
	}
	// AI 会话响应包含用户私有与实时生成内容，禁止任何客户端或中间层缓存。
	w.Header().Set("Cache-Control", "private, no-store")
	parts := strings.Split(strings.TrimPrefix(path, prefix), "/")
	operation := ""
	id := ""
	messageID := ""
	// 按路径分段结构与 HTTP 方法解析具体操作类型及资源 ID。
	if path == prefix && (r.Method == http.MethodPost || r.Method == http.MethodGet) {
		if r.Method == http.MethodPost {
			operation = "create"
		} else {
			operation = "list-owned"
		}
	} else if len(parts) == 2 && parts[0] == "" && parts[1] != "" && (r.Method == http.MethodGet || r.Method == http.MethodDelete) {
		if r.Method == http.MethodGet {
			operation = "read"
		} else {
			operation = "delete"
		}
		id = parts[1]
	} else if len(parts) == 3 && parts[0] == "" && parts[1] != "" && parts[2] == "messages" {
		id = parts[1]
		if r.Method == http.MethodGet {
			operation = "list"
		} else if r.Method == http.MethodPost {
			operation = "append"
		}
	} else if len(parts) == 3 && parts[0] == "" && parts[1] != "" && parts[2] == "generate" && r.Method == http.MethodPost {
		id = parts[1]
		operation = "generate"
	} else if len(parts) == 3 && parts[0] == "" && parts[1] != "" && parts[2] == "knowledge-generate" && r.Method == http.MethodPost {
		id = parts[1]
		operation = "knowledge-generate"
	} else if len(parts) == 3 && parts[0] == "" && parts[1] != "" && parts[2] == "group-generate" && r.Method == http.MethodPost {
		id = parts[1]
		operation = "group-generate"
	} else if len(parts) == 3 && parts[0] == "" && parts[1] != "" && parts[2] == "moderation-generate" && r.Method == http.MethodPost {
		id = parts[1]
		operation = "moderation-generate"
	} else if len(parts) == 5 && parts[0] == "" && parts[1] != "" && parts[2] == "messages" && parts[3] != "" && parts[4] == "moderation-feedback" && r.Method == http.MethodPut {
		id, messageID, operation = parts[1], parts[3], "moderation-feedback"
	}
	if operation == "" {
		respond(w, 404, 40404, "API route not found", nil)
		return true
	}
	// 校验当前操作者登录态；鉴权失败时由 interactionActor 直接写回 401/403 响应。
	actor, ok := interactionActor(w, r, codec, repository)
	if !ok {
		return true
	}
	// 对路径中的会话 ID 执行 URL 解码并强制匹配 UUIDv4 格式，避免非法标识符透传至数据库。
	if id != "" {
		decoded, err := url.PathUnescape(id)
		if err != nil || !conversationUUID.MatchString(decoded) {
			respond(w, 404, 40401, "会话不存在", nil)
			return true
		}
		id = decoded
	}
	store, ok := repository.(aiConversationStore)
	if !ok {
		respond(w, 500, 50001, "服务器内部错误", nil)
		return true
	}
	policy := conversationPolicy(config.ModerationAllowAll, config.ModerationAdminAccounts)
	// 生成类端点若客户端声明接受事件流，则包装 ResponseWriter 并在上下文中注入增量推送回调。
	if strings.HasSuffix(operation, "generate") && wantsAIEventStream(r) {
		stream := &aiStreamResponse{ResponseWriter: w}
		r = r.WithContext(ai.WithStreamDeltas(r.Context(), stream.delta))
		w = stream
	}
	var result interface{}
	var err error
	// 启用群知识文档模式时，历史读取与知识生成均需二次校验 Access Token 归属并注入文档会话凭证。
	if (operation == "list" || operation == "knowledge-generate") && knowledgeDocumentRequestEnabled(r) {
		claims, claimErr := codec.Verify(accessToken(r), auth.Access)
		sessionStore, ok := repository.(translationSessionStore)
		if claimErr != nil || claims.UserID != actor {
			respondTranslationError(w, r, errTranslationSession)
			return true
		}
		if !ok {
			respondTranslationError(w, r, errTranslationUnavailable)
			return true
		}
		r = r.WithContext(context.WithValue(r.Context(), knowledgeDocumentSessionKey{}, knowledgeDocumentSession{sessionStore, claims}))
	}
	switch operation {
	case "list-owned":
		// 解析当前用户会话列表的游标分页与组合过滤参数（用途、知识范围、群组、审核目标）。
		query := parseSessionQuery(r.URL.RawQuery)
		after := ""
		if values, found := query["after_id"]; found {
			if len(values) != 1 || (values[0] != "" && !conversationUUID.MatchString(values[0])) {
				respond(w, 400, 40001, "分页参数错误", nil)
				return true
			}
			after = values[0]
		}
		limit, valid := aiPageParam(query, "limit", 20, 50)
		if !valid || limit == 0 {
			respond(w, 400, 40001, "分页参数错误", nil)
			return true
		}
		purpose := ""
		if values, found := query["purpose"]; found {
			if len(values) != 1 || values[0] == "" || !validListPurpose(values[0]) {
				respond(w, 400, 40001, "会话用途错误", nil)
				return true
			}
			purpose = values[0]
		}
		var scope knowledgeScope
		if values, found := query["knowledge_scope"]; found {
			if len(values) != 1 || !knowledgeScope(values[0]).valid() || (purpose != "" && purpose != "knowledge") {
				respond(w, 400, 40001, "知识范围错误", nil)
				return true
			}
			scope = knowledgeScope(values[0])
			// 仅传 knowledge_scope 时自动收敛 purpose 为 knowledge，确保筛选语义一致。
			purpose = "knowledge"
		}
		var groupID *int64
		if _, found := query["group_id"]; found {
			value, valid := aiPageParam(query, "group_id", 0, 9007199254740991)
			if purpose != "group" || !valid || value < 1 {
				respond(w, 400, 40001, "群组参数错误", nil)
				return true
			}
			groupID = &value
		}
		targetTitle := ""
		kinds, hasKind := query["target_type"]
		_, hasTarget := query["target_id"]
		// 审核会话支持按 target_type + target_id 联合定位，内部映射为约定的标题前缀格式。
		if hasKind || hasTarget {
			targetID, valid := aiPageParam(query, "target_id", 0, 999999999999999)
			if purpose != "moderation" || len(kinds) != 1 || moderationAdviceContract.Queries[kinds[0]] == "" ||
				!valid || targetID < 1 {
				respond(w, 400, 40001, "审核对象错误", nil)
				return true
			}
			targetTitle = "moderation:" + kinds[0] + ":" + strconv.FormatInt(targetID, 10)
		}
		result, err = store.listAIConversations(r.Context(), actor, after, int(limit), purpose, groupID, targetTitle, scope, policy)
	case "create":
		body, valid := readAIConversationBody(r)
		if !valid {
			respond(w, 400, 40001, "请求体必须是 JSON 对象", nil)
			return true
		}
		input, valid := parseAIConversationInput(body)
		if !valid {
			respond(w, 400, 40001, "会话参数错误", nil)
			return true
		}
		result, err = store.createAIConversation(r.Context(), actor, input, policy)
	case "read":
		result, err = store.readAIConversation(r.Context(), actor, id, policy)
	case "delete":
		err = store.deleteAIConversation(r.Context(), actor, id, policy)
	case "append":
		body, valid := readAIConversationBody(r)
		if !valid {
			respond(w, 400, 40001, "请求体必须是 JSON 对象", nil)
			return true
		}
		content, valid := body["content"].(string)
		if len(body) != 1 || !valid || content == "" || len(content) > 65536 {
			respond(w, 400, 40001, "消息参数错误", nil)
			return true
		}
		result, err = store.appendAIUserMessage(r.Context(), actor, id, content, policy)
	case "list":
		// 消息历史支持 after_sequence 向后翻页或 before_sequence 向前翻页，二者互斥且 before 须为正数。
		query := parseSessionQuery(r.URL.RawQuery)
		after, valid := aiPageParam(query, "after_sequence", 0, 9999999999)
		if !valid {
			respond(w, 400, 40001, "分页参数错误", nil)
			return true
		}
		before, valid := aiPageParam(query, "before_sequence", 0, 10000000000)
		if !valid || (query.Has("before_sequence") && (before == 0 || query.Has("after_sequence"))) {
			respond(w, 400, 40001, "分页参数错误", nil)
			return true
		}
		limit, valid := aiPageParam(query, "limit", 20, 50)
		if !valid || limit == 0 {
			respond(w, 400, 40001, "分页参数错误", nil)
			return true
		}
		result, err = store.listAIConversationMessages(r.Context(), actor, id, after, before, limit, policy)
	case "generate":
		// 限长多读 1 字节（4097），以便精确识别超过 4096 字节的请求体。
		body, readErr := io.ReadAll(io.LimitReader(r.Body, 4097))
		input, parseErr := parseWritingRequest(body)
		if readErr != nil || parseErr != nil {
			respond(w, 400, 40001, "写作生成参数错误", nil)
			return true
		}
		writer, ok := repository.(aiWritingStore)
		if !ok {
			respond(w, 500, 50001, "服务器内部错误", nil)
			return true
		}
		result, err = generateAIWriting(r.Context(), writer, actor, id, policy, config, input)
	case "group-generate":
		body, readErr := io.ReadAll(io.LimitReader(r.Body, 4097))
		request, parseErr := parseGroupDraftRequest(body)
		if readErr != nil || len(body) > 4096 || parseErr != nil {
			respond(w, 400, 40001, "群运营草稿参数错误", nil)
			return true
		}
		group, ok := repository.(groupDraftStore)
		if !ok {
			respond(w, 503, 50301, "服务暂不可用，请稍后重试。", nil)
			return true
		}
		var message *conversationMessage
		message, err = generateGroupDraft(r.Context(), group, actor, id, policy, config, request)
		if err == nil {
			// 无错误但未生成消息表示群内可见证据不足，显式返回 insufficient_evidence 状态。
			status := "generated"
			if message == nil {
				status = "insufficient_evidence"
			}
			result = map[string]interface{}{"status": status, "message": message}
		}
	case "moderation-generate":
		body, readErr := io.ReadAll(io.LimitReader(r.Body, 4097))
		request, parseErr := parseModerationAdviceRequest(body)
		if readErr != nil || len(body) > 4096 || parseErr != nil {
			respond(w, 400, 40001, "审核建议参数错误", nil)
			return true
		}
		moderation, ok := repository.(moderationAdviceStore)
		if !ok {
			respond(w, 503, 50301, "服务暂不可用，请稍后重试。", nil)
			return true
		}
		var message *conversationMessage
		message, err = generateModerationAdvice(r.Context(), moderation, actor, id, policy, config, request)
		if err == nil {
			status := "generated"
			if message == nil {
				status = "insufficient_evidence"
			}
			result = map[string]interface{}{"status": status, "message": message}
		}
	case "moderation-feedback":
		messageID, decodeErr := url.PathUnescape(messageID)
		if decodeErr != nil || !conversationUUID.MatchString(messageID) {
			respond(w, 404, 40401, "会话不存在", nil)
			return true
		}
		body, readErr := io.ReadAll(io.LimitReader(r.Body, 4097))
		rating, valid := parseModerationRating(body)
		if readErr != nil || len(body) > 4096 || !valid {
			respond(w, 400, 40001, "审核反馈参数错误", nil)
			return true
		}
		feedback, ok := repository.(moderationFeedbackStore)
		if !ok {
			respond(w, 503, 50301, "服务暂不可用，请稍后重试。", nil)
			return true
		}
		result, err = feedback.saveModerationFeedback(r.Context(), actor, id, messageID, rating, policy)
	case "knowledge-generate":
		body, readErr := io.ReadAll(io.LimitReader(r.Body, 4097))
		if readErr != nil || len(body) > 4096 {
			respond(w, 400, 40001, "知识检索参数错误", nil)
			return true
		}
		input, parseErr := parseKnowledgeSearchBody(body)
		if parseErr != nil {
			respond(w, 400, 40001, "知识检索参数错误", nil)
			return true
		}
		knowledge, ok := repository.(knowledgeConversationStore)
		if !ok {
			respond(w, 500, 50001, "服务器内部错误", nil)
			return true
		}
		var message *conversationMessage
		message, err = generateKnowledgeConversation(r.Context(), knowledge, actor, id, policy, config, input)
		if err == nil {
			status := "generated"
			if message == nil {
				status = "insufficient_evidence"
			}
			result = map[string]interface{}{"status": status, "message": message}
		}
	}
	// 将各类领域错误统一映射为 HTTP 状态码与业务错误码，避免暴露内部实现细节。
	if err != nil {
		var exhausted aiQuotaExceeded
		switch {
		case errors.As(err, &exhausted):
			w.Header().Set("Retry-After", strconv.FormatInt(exhausted.retryAfter, 10))
			respond(w, 429, 42901, "AI 请求额度已用完，请稍后重试", nil)
		case errors.Is(err, errAIQuotaUnavailable):
			respond(w, 503, 50301, "服务暂不可用，请稍后重试。", nil)
		case errors.Is(err, errTranslationSession), errors.Is(err, errTranslationUnavailable):
			respondTranslationError(w, r, err)
		case operation == "moderation-feedback" && errors.Is(err, errConversationInvalid):
			respond(w, 400, 40001, "审核反馈参数错误", nil)
		case operation == "moderation-generate" && errors.Is(err, errConversationInvalid):
			respond(w, 400, 40001, "审核建议参数错误", nil)
		case operation == "group-generate" && errors.Is(err, errConversationInvalid):
			respond(w, 400, 40001, "群运营草稿参数错误", nil)
		case errors.Is(err, errConversationInvalid):
			respond(w, 400, 40001, "会话参数错误", nil)
		case errors.Is(err, errConversationNotFound):
			respond(w, 404, 40401, "会话不存在", nil)
		case errors.Is(err, errConversationForbidden):
			respond(w, 403, 40301, "权限不足", nil)
		case errors.Is(err, errConversationSchema):
			respond(w, 503, 50301, "服务暂不可用，请稍后重试。", nil)
		case errors.Is(err, errConversationConflict):
			respond(w, 409, 40901, "会话已变更，请重试", nil)
		case errors.Is(err, errWritingContext):
			respond(w, 400, 40001, "写作会话上下文不可用", nil)
		case errors.Is(err, errKnowledgeConversationContext), errors.Is(err, errKnowledgeInvalid), errors.Is(err, errKnowledgeContextTooLarge):
			respond(w, 400, 40001, "知识会话上下文不可用", nil)
		case errors.Is(err, errKnowledgeProvider), errors.Is(err, errKnowledgeCitations), errors.Is(err, errKnowledgeSourceChanged), errors.Is(err, errKnowledgeAnswerInvalid), errors.Is(err, context.Canceled), errors.Is(err, context.DeadlineExceeded):
			respond(w, 503, 50301, "服务暂不可用，请稍后重试。", nil)
		case errors.Is(err, errWritingUnavailable), errors.Is(err, errSkillUnavailable), errors.Is(err, errSkillConfigUnavailable), errors.Is(err, errGroupDraftUnavailable):
			respond(w, 503, 50301, "服务暂不可用，请稍后重试。", nil)
		case errors.Is(err, errModerationAdviceUnavailable), errors.Is(err, errTermsAuthorityUnavailable):
			respond(w, 503, 50301, "服务暂不可用，请稍后重试。", nil)
		default:
			respond(w, 500, 50001, "服务器内部错误", nil)
		}
		return true
	}
	respond(w, 200, 200, "success", result)
	return true
}
// readAIConversationBody 限长（1 MiB）读取并反序列化顶层 JSON 对象，
// 同时校验 UTF-8、非法 UTF-16 代理对以及顶层成员数以拦截重复键注入。
func readAIConversationBody(r *http.Request) (map[string]interface{}, bool) {
	const maxBytes = 1 << 20
	raw, err := io.ReadAll(io.LimitReader(r.Body, maxBytes+1))
	if err != nil || len(raw) > maxBytes || !utf8.Valid(raw) || !validJSONSurrogates(raw) {
		return nil, false
	}
	var body map[string]interface{}
	if json.Unmarshal(raw, &body) != nil || body == nil || hasTooManyJSONMembers(raw, len(body)) {
		return nil, false
	}
	return body, true
}

// aiPageParam 解析单值非负十进制整数查询参数；参数未出现时返回 fallback，超出 max 或格式异常返回 false。
func aiPageParam(values url.Values, key string, fallback, max int64) (int64, bool) {
	items, found := values[key]
	if !found {
		return fallback, true
	}
	if len(items) != 1 || !aiDecimal.MatchString(items[0]) {
		return 0, false
	}
	n, err := strconv.ParseInt(items[0], 10, 64)
	return n, err == nil && n <= max
}

// parseAIConversationInput 对创建会话请求体执行字段白名单与类型边界校验，
// 随后委托 validateConversationInput 完成业务组合规则校验（如用途与群 ID / 知识范围联动）。
func parseAIConversationInput(body map[string]interface{}) (conversationInput, bool) {
	// 严格拒绝未知字段，防止客户端传入失效参数或伪造控制项。
	for key := range body {
		if key != "purpose" && key != "group_id" && key != "title" && key != "knowledge_scope" {
			return conversationInput{}, false
		}
	}
	purpose, ok := body["purpose"].(string)
	if !ok {
		return conversationInput{}, false
	}
	input := conversationInput{Purpose: purpose}
	if value, present := body["knowledge_scope"]; present {
		scope, valid := value.(string)
		if !valid || !knowledgeScope(scope).valid() {
			return input, false
		}
		input.KnowledgeScope = knowledgeScope(scope)
	}
	// JSON 数字统一解码为 float64，此处确保 group_id 为 JS 安全正整数范围（1..2^53-1）。
	if value := body["group_id"]; value != nil {
		group, ok := value.(float64)
		if !ok || math.IsNaN(group) || math.IsInf(group, 0) || group != math.Trunc(group) || group <= 0 || group > 9007199254740991 {
			return input, false
		}
		id := int64(group)
		input.GroupID = &id
	}
	if value := body["title"]; value != nil {
		title, ok := value.(string)
		if !ok {
			return input, false
		}
		input.Title = title
	}
	input, err := validateConversationInput(input)
	return input, err == nil
}
