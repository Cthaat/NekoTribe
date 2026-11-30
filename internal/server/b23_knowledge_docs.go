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

const knowledgeDocsListTemplate = "/api/v2/groups/{id}/knowledge-docs"
const knowledgeDocsItemTemplate = knowledgeDocsListTemplate + "/{doc_id}"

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

func knowledgeDocNumber(value string, max int64) (int64, bool) {
	number, err := strconv.ParseInt(value, 10, 64)
	return number, err == nil && publicID.MatchString(value) && number <= max
}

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
		return query, query.revision > 0
	default:
		valid := readKnowledgeDocBody(r, &query)
		return query, valid
	}
}

func readKnowledgeDocBody(r *http.Request, query *knowledgeDocQuery) bool {
	media, _, err := mime.ParseMediaType(r.Header.Get("Content-Type"))
	if err != nil || media != "application/json" {
		return false
	}
	raw, err := io.ReadAll(io.LimitReader(r.Body, 400001))
	if err != nil || len(raw) > 400000 {
		return false
	}
	if _, valid := ai.DecodeScalarJSON(raw, 2); !valid {
		return false
	}
	var fields map[string]json.RawMessage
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

func knowledgeDocsRoute(w http.ResponseWriter, r *http.Request, codec *auth.TokenManager, repository SessionRepository, config RefreshConfig) bool {
	if !config.knowledgeDocsEnabled {
		return false
	}
	group, doc, template := knowledgeDocsSegments(r.URL.EscapedPath())
	if template == "" || !knowledgeDocMethod(r.Method, doc != "") {
		return false
	}
	w.Header().Set("Cache-Control", "private, no-store")
	tier := classifyAdmission(r.Method, "groups/knowledge-docs")
	if applyAdmissionToPath(w, r, config, tier, template, false) {
		return true
	}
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

func knowledgeDocMethod(method string, detail bool) bool {
	return method == http.MethodGet || detail && (method == http.MethodPatch || method == http.MethodDelete) || !detail && method == http.MethodPost
}
