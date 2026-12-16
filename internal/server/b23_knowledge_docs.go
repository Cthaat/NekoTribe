// b23_knowledge_docs.go 实现 B2.3 群组知识文档的 HTTP 路由层：
// 负责解析集合与单文档路径、准入限流、Access Token 与服务端会话校验、
// 查询参数与 JSON 请求体的严格防呆校验，并委托仓储层执行读写及映射 V2 错误响应。
package server

import (
	"encoding/json"
	"errors"
	"io"
	"mime"
	"net/http"
	"net/url"
	"strconv"
	"strings"

	"github.com/Cthaat/NekoTribe/backend-go/internal/ai"
	"github.com/Cthaat/NekoTribe/backend-go/internal/auth"
)

// 群组知识文档列表与单文档路由模板，用于指标打点与准入控制归类。
const knowledgeDocsListTemplate = "/api/v2/groups/{id}/knowledge-docs"
const knowledgeDocsItemTemplate = knowledgeDocsListTemplate + "/{doc_id}"

// knowledgeDocsSegments 从 URL 转义路径中提取群组 ID 段、文档 ID 段与归一化路由模板；
// 仅匹配 `/api/v2/groups/{id}/knowledge-docs` 及 `/api/v2/groups/{id}/knowledge-docs/{doc_id}`，
// 拒绝空段或多级子路径。
func knowledgeDocsSegments(path string) (group, doc, template string) {
	rest, found := strings.CutPrefix(path, "/api/v2/groups/")
	if !found {
		return "", "", ""
	}
	group, rest, found = strings.Cut(rest, "/")
	if !found || group == "" {
		return "", "", ""
	}
	collection, doc, detail := strings.Cut(rest, "/")
	if collection != "knowledge-docs" || detail && (doc == "" || strings.Contains(doc, "/")) {
		return "", "", ""
	}
	if detail {
		return group, doc, knowledgeDocsItemTemplate
	}
	return group, "", knowledgeDocsListTemplate
}

// knowledgeDocNumber 将字符串解析为受 publicID 格式与上限 max 约束的正整数 ID/版本号。
func knowledgeDocNumber(value string, max int64) (int64, bool) {
	number, err := strconv.ParseInt(value, 10, 64)
	return number, err == nil && publicID.MatchString(value) && number <= max
}

// parseKnowledgeDocQuery 解析路径参数、查询参数及请求体，构造仓储层所需的 knowledgeDocQuery。
// 约束：默认分页 limit=20；GET 列表仅接受 limit(<=50) 与 before_id；DELETE 必须提供正整数 revision；
// POST/PATCH 委托 readKnowledgeDocBody 解析并校验 JSON 请求体。
func parseKnowledgeDocQuery(r *http.Request, groupPath, docPath string) (knowledgeDocQuery, bool) {
	query := knowledgeDocQuery{method: r.Method, limit: 20}
	group, err := url.PathUnescape(groupPath)
	var valid bool
	query.group, valid = knowledgeDocNumber(group, summaryMaxID)
	if err != nil || !valid {
		return query, false
	}
	if docPath != "" {
		doc, err := url.PathUnescape(docPath)
		query.doc, valid = knowledgeDocNumber(doc, summaryMaxID)
		if err != nil || !valid {
			return query, false
		}
	}
	params, err := url.ParseQuery(r.URL.RawQuery)
	if err != nil {
		return query, false
	}
	// 严格白名单校验查询参数：禁止同名重复参数，所有值必须为合法正整数。
	for name, values := range params {
		if len(values) != 1 {
			return query, false
		}
		number, valid := knowledgeDocNumber(values[0], summaryMaxID)
		if !valid {
			return query, false
		}
		switch {
		case query.method == http.MethodGet && query.doc == 0 && name == "limit" && number <= 50:
			query.limit = int(number)
		case query.method == http.MethodGet && query.doc == 0 && name == "before_id":
			query.before = number
		case query.method == http.MethodDelete && name == "revision":
			query.revision = number
		default:
			return query, false
		}
	}
	switch query.method {
	case http.MethodGet:
		return query, true
	case http.MethodDelete:
		// 删除单文档必须显式携带期望版本号用于乐观锁校验。
		return query, query.revision > 0
	default:
		valid := readKnowledgeDocBody(r, &query)
		return query, valid
	}
}

// readKnowledgeDocBody 读取并严格校验 POST/PATCH 的 JSON 请求体：
// 限制 Content-Type 为 application/json、体长不超过 400KB、标量 JSON 嵌套深度 <=2 且无重复/未知字段；
// POST 要求同时提供 title 与 content，PATCH 要求提供乐观锁 revision 且至少修改 title 或 content 之一。
func readKnowledgeDocBody(r *http.Request, query *knowledgeDocQuery) bool {
	media, _, err := mime.ParseMediaType(r.Header.Get("Content-Type"))
	if err != nil || media != "application/json" {
		return false
	}
	// 多读 1 字节用于准确探测是否超出 400000 字节上限。
	raw, err := io.ReadAll(io.LimitReader(r.Body, 400001))
	if err != nil || len(raw) > 400000 {
		return false
	}
	// 先做受限深度的标量 JSON 语法校验，防范深层嵌套或非法数值。
	if _, valid := ai.DecodeScalarJSON(raw, 2); !valid {
		return false
	}
	var fields map[string]json.RawMessage
	// 借助 hasTooManyJSONMembers 检测 JSON 原始文本中是否存在重复键。
	if json.Unmarshal(raw, &fields) != nil || fields == nil || hasTooManyJSONMembers(raw, len(fields)) {
		return false
	}
	for name, field := range fields {
		switch {
		case name == "title" || name == "content":
			var text *string
			maxBytes := 65536
			if name == "title" {
				maxBytes = 256
			}
			if json.Unmarshal(field, &text) != nil || text == nil || !validKnowledgeDocText(*text, maxBytes) {
				return false
			}
			if name == "title" {
				query.title = text
			} else {
				query.content = text
			}
		case name == "revision" && query.method == http.MethodPatch:
			var valid bool
			// 直接对原始 JSON token 校验正整数，拒绝字符串或科学计数法。
			query.revision, valid = knowledgeDocNumber(string(field), summaryMaxID)
			if !valid {
				return false
			}
		default:
			return false
		}
	}
	if query.method == http.MethodPost {
		return query.title != nil && query.content != nil
	}
	return query.revision > 0 && (query.title != nil || query.content != nil)
}

// knowledgeDocsRoute 处理 `/api/v2/groups/{id}/knowledge-docs` 相关路由，返回 true 表示已接管响应。
// 执行链路：开关检查 -> 路径与方法匹配 -> 准入限流 -> Access Token 与活跃会话校验 -> 参数解析 -> 仓储事务执行。
func knowledgeDocsRoute(w http.ResponseWriter, r *http.Request, codec *auth.TokenManager, repository SessionRepository, config RefreshConfig) bool {
	if !config.knowledgeDocsEnabled {
		return false
	}
	group, doc, template := knowledgeDocsSegments(r.URL.EscapedPath())
	if template == "" || !knowledgeDocMethod(r.Method, doc != "") {
		return false
	}
	// 知识文档受群主权限保护，禁止任何中间缓存或浏览器持久化缓存。
	w.Header().Set("Cache-Control", "private, no-store")
	tier := classifyAdmission(r.Method, "groups/knowledge-docs")
	if applyAdmissionToPath(w, r, config, tier, template, false) {
		return true
	}
	// 将内部领域错误映射为对外统一的 V2 HTTP 状态码与业务错误码；未知错误统一降级为 503。
	replyError := func(err error) {
		status, code, message := 503, 50301, "服务暂不可用，请稍后重试。"
		switch {
		case errors.Is(err, errTranslationSession):
			status, code, message = 401, 40101, "Token无效或已过期"
		case errors.Is(err, errGroupDetailMissing):
			status, code, message = 404, 40401, "内容不存在"
		case errors.Is(err, errKnowledgeDocForbidden):
			status, code, message = 403, 40301, "需要当前群主权限"
		case errors.Is(err, errKnowledgeDocConflict):
			status, code, message = 409, 40901, "文档版本冲突"
		}
		respondV2HTTPErrorPath(w, r, template, status, code, message)
	}
	token := accessToken(r)
	if token == "" || codec == nil {
		replyError(errTranslationSession)
		return true
	}
	claims, err := codec.Verify(token, auth.Access)
	if err != nil {
		replyError(errTranslationSession)
		return true
	}
	store, ok := repository.(knowledgeDocsStore)
	if !ok {
		replyError(errSessionStore)
		return true
	}
	ctx := r.Context()
	// 在解析请求体之前先验证服务端会话活性，避免未认证流量消耗解析开销。
	if err := checkTranslationSession(ctx, store, claims); err != nil {
		replyError(err)
		return true
	}
	query, valid := parseKnowledgeDocQuery(r, group, doc)
	if !valid {
		respondV2HTTPErrorPath(w, r, template, 400, 40001, "文档参数错误")
		return true
	}
	result, err := store.manageKnowledgeDocs(ctx, claims, query)
	if err != nil {
		replyError(err)
		return true
	}
	w.Header().Set("Content-Type", "application/json; charset=utf-8")
	_ = json.NewEncoder(w).Encode(struct {
		Code    int                   `json:"code"`
		Message string                `json:"message"`
		Data    any                   `json:"data"`
		Meta    *knowledgeDocListMeta `json:"meta"`
	}{200, "success", result.data, result.meta})
	return true
}

// knowledgeDocMethod 判断当前端点（detail=true 为单文档，false 为文档集合）是否支持该 HTTP 方法。
func knowledgeDocMethod(method string, detail bool) bool {
	return method == http.MethodGet || detail && (method == http.MethodPatch || method == http.MethodDelete) || !detail && method == http.MethodPost
}
