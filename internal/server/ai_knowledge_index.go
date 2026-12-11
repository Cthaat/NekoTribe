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

var errKnowledgeIndexTransient = errors.New("knowledge index temporarily unavailable")

var knowledgeIndexHTTP = &http.Client{
	Timeout:       11 * time.Second,
	CheckRedirect: func(_ *http.Request, _ []*http.Request) error { return http.ErrUseLastResponse },
}

// The index supplies references only. The knowledge turn hydrates every reference using the caller's permissions.
func discoverIndexedKnowledge(ctx context.Context, viewer int64, address, query string, limit int) ([]knowledgeSource, error) {
	return discoverScopedIndexedKnowledge(ctx, viewer, address, query, limit, nil)
}

func discoverScopedIndexedKnowledge(ctx context.Context, viewer int64, address, query string, limit int, groupID *int64) ([]knowledgeSource, error) {
	return requestIndexedKnowledge(ctx, viewer, address, query, limit, groupID, false)
}

func requestIndexedKnowledge(ctx context.Context, viewer int64, address, query string, limit int, groupID *int64, documents bool) ([]knowledgeSource, error) {
	if ctx.Err() != nil {
		return nil, errKnowledgeProvider
	}
	term := strings.TrimFunc(query, jsTrimSpace)
	if limit < 1 || limit > 20 || term == "" || !utf8.ValidString(term) || len(term) > 256 || strings.IndexFunc(term, func(r rune) bool { return r <= 0x1f || r == 0x7f }) >= 0 {
		return nil, errKnowledgeInvalid
	}
	token := os.Getenv("AI_INDEX_SERVICE_TOKEN")
	if len(address) > 2048 || !ai.ValidHTTPBaseURL(address) || len(token) < 32 || len(token) > 512 ||
		strings.IndexFunc(token, func(r rune) bool { return r <= ' ' || r > '~' }) >= 0 {
		return nil, errKnowledgeProvider
	}
	path := "/internal/v1/knowledge/search"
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
		switch response.StatusCode {
		case http.StatusTooManyRequests, http.StatusBadGateway, http.StatusServiceUnavailable, http.StatusGatewayTimeout:
			return nil, errKnowledgeIndexTransient
		}
		return nil, errKnowledgeProvider
	}
	const maxBody = 8192
	body, err := io.ReadAll(io.LimitReader(response.Body, maxBody+1))
	if err != nil || ctx.Err() != nil || len(body) > maxBody || !utf8.Valid(body) {
		return nil, errKnowledgeProvider
	}
	return decodeIndexedKnowledge(body, viewer, limit, groupID, documents, expectedFields)
}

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
	if groupID != nil {
		var responseGroup int64
		if json.Unmarshal(result["group_id"], &responseGroup) != nil || responseGroup != *groupID {
			return nil, errKnowledgeProvider
		}
	}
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
			if chunk == nil || len(fields) != 5 || hasTooManyJSONMembers(raw, fieldCount) ||
				json.Unmarshal(fields["kind"], &source.Kind) != nil || source.Kind != knowledgeDocKind ||
				json.Unmarshal(fields["group_id"], &source.GroupID) != nil || groupID == nil || source.GroupID != *groupID ||
				json.Unmarshal(fields["doc_id"], &source.ID) != nil ||
				json.Unmarshal(fields["revision"], &source.Revision) != nil ||
				json.Unmarshal(fields["version"], &source.Version) != nil {
				return nil, errKnowledgeProvider
			}
		} else {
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
