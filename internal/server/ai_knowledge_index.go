// 本文件实现外部知识语义/向量索引服务的 HTTP 客户端与响应严校验解码逻辑。
// 索引服务仅返回候选引用与分块偏移，不返回原文；上游（ai_knowledge_discovery.go、ai_knowledge_scope.go）
// 必须在主库中按当前查看者权限重新水合每条引用，确保索引异步延迟不会引发越权内容暴露。
package server

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"io"
	"net/http"
	"os"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/Cthaat/NekoTribe/backend-go/internal/ai"
)

// errKnowledgeIndexTransient 表示索引服务出现网络异常或 429/502/503/504 瞬时故障，调用方可按策略决定是否降级。
var errKnowledgeIndexTransient = errors.New("knowledge index temporarily unavailable")

// knowledgeIndexHTTP 为访问内部索引服务与运维探测共用的 HTTP 客户端，禁用自动重定向以防跳转篡改目标。
var knowledgeIndexHTTP = &http.Client{
	Timeout:       11 * time.Second,
	CheckRedirect: func(_ *http.Request, _ []*http.Request) error { return http.ErrUseLastResponse },
}

// The index supplies references only. The knowledge turn hydrates every reference using the caller's permissions.
// discoverIndexedKnowledge 请求公共知识范围的外部索引召回结果。
func discoverIndexedKnowledge(ctx context.Context, viewer int64, address, query string, limit int) ([]knowledgeSource, error) {
	return discoverScopedIndexedKnowledge(ctx, viewer, address, query, limit, nil)
}

// discoverScopedIndexedKnowledge 请求限定于指定群（groupID 非空）或公共范围的索引召回结果（不含群文档模式）。
func discoverScopedIndexedKnowledge(ctx context.Context, viewer int64, address, query string, limit int, groupID *int64) ([]knowledgeSource, error) {
	return requestIndexedKnowledge(ctx, viewer, address, query, limit, groupID, false)
}

// requestIndexedKnowledge 构造并发送索引服务检索请求，支持公共、群贴评与群知识文档三种模式。
// 负责校验查询词、服务地址与 Bearer 令牌格式，按模式切换接口路径与能力协商头，
// 将瞬时网络/限流/网关错误映射为 errKnowledgeIndexTransient，其余异常 fail-closed 为 errKnowledgeProvider。
func requestIndexedKnowledge(ctx context.Context, viewer int64, address, query string, limit int, groupID *int64, documents bool) ([]knowledgeSource, error) {
	if ctx.Err() != nil {
		return nil, errKnowledgeProvider
	}
	term := strings.TrimFunc(query, jsTrimSpace)
	if limit < 1 || limit > 20 || term == "" || !utf8.ValidString(term) || len(term) > 256 || strings.IndexFunc(term, func(r rune) bool { return r <= 0x1f || r == 0x7f }) >= 0 {
		return nil, errKnowledgeInvalid
	}
	// 校验索引基址与内部鉴权令牌合法性（长度 32..512 且仅含可见 ASCII 字符）。
	token := os.Getenv("AI_INDEX_SERVICE_TOKEN")
	if len(address) > 2048 || !ai.ValidHTTPBaseURL(address) || len(token) < 32 || len(token) > 512 ||
		strings.IndexFunc(token, func(r rune) bool { return r <= ' ' || r > '~' }) >= 0 {
		return nil, errKnowledgeProvider
	}
	path := "/internal/v1/knowledge/search"
	// expectedFields 记录响应顶层 JSON 严格期望的键数量（基础为 version + candidates）。
	expectedFields := 2
	var viewerID *int64
	if documents {
		if groupID == nil || !validKnowledgeID(*groupID) || !validKnowledgeID(viewer) {
			return nil, errKnowledgeInvalid
		}
		viewerID = &viewer
		expectedFields++
	}
	if groupID != nil {
		path = scopedKnowledgeContract().GroupIndexPath
		if path == "" || *groupID <= 0 || *groupID > maxKnowledgeGroupID {
			return nil, errKnowledgeInvalid
		}
		expectedFields++
	}
	payload, err := json.Marshal(struct {
		Query    string `json:"query"`
		Limit    int    `json:"limit"`
		GroupID  *int64 `json:"group_id,omitempty"`
		ViewerID *int64 `json:"viewer_id,omitempty"`
	}{term, limit, groupID, viewerID})
	if err != nil {
		return nil, errKnowledgeProvider
	}
	request, err := http.NewRequestWithContext(ctx, http.MethodPost, strings.TrimRight(address, "/")+path, bytes.NewReader(payload))
	if err != nil {
		return nil, errKnowledgeProvider
	}
	request.Header.Set("Authorization", "Bearer "+token)
	request.Header.Set("Content-Type", "application/json")
	request.Header.Set("X-Neko-Knowledge-Chunks", "1")
	request.Header.Set("X-Neko-Knowledge-Group-Sources", "1")
	if documents {
		request.Header.Set(knowledgeDocCapabilityHeader, knowledgeDocCapability)
	}
	response, err := knowledgeIndexHTTP.Do(request)
	if err != nil {
		if ctx.Err() != nil {
			return nil, errKnowledgeProvider
		}
		return nil, errKnowledgeIndexTransient
	}
	defer response.Body.Close()
	if ctx.Err() != nil {
		return nil, errKnowledgeProvider
	}
	if response.StatusCode != http.StatusOK {
		// 仅将明确属于瞬时过载/上游不可达的状态码视为可降级瞬时故障。
		switch response.StatusCode {
		case http.StatusTooManyRequests, http.StatusBadGateway, http.StatusServiceUnavailable, http.StatusGatewayTimeout:
			return nil, errKnowledgeIndexTransient
		}
		return nil, errKnowledgeProvider
	}
	// 响应体硬上限 8192 字节，防止恶意或异常大包耗尽内存。
	const maxBody = 8192
	body, err := io.ReadAll(io.LimitReader(response.Body, maxBody+1))
	if err != nil || ctx.Err() != nil || len(body) > maxBody || !utf8.Valid(body) {
		return nil, errKnowledgeProvider
	}
	return decodeIndexedKnowledge(body, viewer, limit, groupID, documents, expectedFields)
}

// decodeIndexedKnowledge 对索引服务返回的 JSON 响应执行严格线格式与业务不变量校验：
// 校验顶层键集合、协议版本、群 ID/文档能力回显，逐项检查 chunk 边界与字段数，
// 最后将全部候选交由 validateKnowledgeCandidates 统一校验去重与版本摘要格式。
func decodeIndexedKnowledge(body []byte, viewer int64, limit int, groupID *int64, documents bool, expectedFields int) ([]knowledgeSource, error) {
	// Struct decoding accepts case-insensitive aliases. Check wire keys before decoding values.
	var result map[string]json.RawMessage
	var version int
	var candidates []json.RawMessage
	if json.Unmarshal(body, &result) != nil || len(result) != expectedFields ||
		json.Unmarshal(result["version"], &version) != nil || version != 1 ||
		json.Unmarshal(result["candidates"], &candidates) != nil || candidates == nil || len(candidates) > limit {
		return nil, errKnowledgeProvider
	}
	// 群范围查询必须核对响应回显的 group_id 与请求一致，防错群串流。
	if groupID != nil {
		var responseGroup int64
		if json.Unmarshal(result["group_id"], &responseGroup) != nil || responseGroup != *groupID {
			return nil, errKnowledgeProvider
		}
	}
	// 文档模式额外核对 capability 回显，并校验原始字节中不存在重复 JSON 键。
	if documents {
		var capability string
		if json.Unmarshal(result["capability"], &capability) != nil || capability != knowledgeDocCapability ||
			hasTooManyJSONMembers(body, expectedFields) {
			return nil, errKnowledgeProvider
		}
	}
	sources := make([]knowledgeSource, 0, len(candidates))
	for _, raw := range candidates {
		var fields map[string]json.RawMessage
		if json.Unmarshal(raw, &fields) != nil {
			return nil, errKnowledgeProvider
		}
		chunk := fields["chunk"]
		source := knowledgeSource{indexed: true}
		if chunk != nil {
			if json.Unmarshal(chunk, &source.Chunk) != nil || source.Chunk == nil || *source.Chunk < 0 || *source.Chunk > 102 {
				return nil, errKnowledgeProvider
			}
		}
		fieldCount := len(fields)
		delete(fields, "chunk")
		if documents {
			// 文档候选必须附带合法 chunk 及精确 5 个身份字段，且 group_id 严格匹配当前群。
			if chunk == nil || len(fields) != 5 || hasTooManyJSONMembers(raw, fieldCount) ||
				json.Unmarshal(fields["kind"], &source.Kind) != nil || source.Kind != knowledgeDocKind ||
				json.Unmarshal(fields["group_id"], &source.GroupID) != nil || groupID == nil || source.GroupID != *groupID ||
				json.Unmarshal(fields["doc_id"], &source.ID) != nil ||
				json.Unmarshal(fields["revision"], &source.Revision) != nil ||
				json.Unmarshal(fields["version"], &source.Version) != nil {
				return nil, errKnowledgeProvider
			}
		} else {
			// 非文档候选必须精确含 kind/id/version 三字段且禁止混入文档类型；群范围查询下仅允许群帖/群评。
			if len(fields) != 3 || json.Unmarshal(fields["kind"], &source.Kind) != nil || source.Kind == knowledgeDocKind ||
				json.Unmarshal(fields["id"], &source.ID) != nil || json.Unmarshal(fields["version"], &source.Version) != nil ||
				(groupID != nil && !isGroupKnowledgeKind(source.Kind)) {
				return nil, errKnowledgeProvider
			}
		}
		sources = append(sources, source)
	}
	if validateKnowledgeCandidates(viewer, knowledgeCandidates(sources)) != nil {
		return nil, errKnowledgeProvider
	}
	return sources, nil
}
