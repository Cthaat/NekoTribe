package server

import (
	"context"
	"errors"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/Cthaat/NekoTribe/backend-go/internal/ai"
)

func TestGroupDocumentIndexRejectsWrongScopeAndShape(t *testing.T) {
	group := int64(42)
	version := strings.Repeat("a", 64)
	reference := `{"kind":"group_knowledge_doc","group_id":42,"doc_id":9,"revision":3,"version":"` + version + `","chunk":2}`
	envelope := func(candidate string) string {
		return `{"version":1,"capability":"group-knowledge-doc-v1","group_id":42,"candidates":[` + candidate + `]}`
	}
	got, err := decodeIndexedKnowledge([]byte(envelope(reference)), 10, 4, &group, true, 4)
	want := knowledgeCandidate{Kind: knowledgeDocKind, GroupID: group, ID: 9, Revision: 3, Version: version}
	if err != nil || len(got) != 1 || got[0].reference() != want || got[0].Chunk == nil || *got[0].Chunk != 2 {
		t.Fatalf("valid document index response was not preserved: %v", err)
	}
	for name, body := range map[string]string{
		"cross-group":     envelope(strings.Replace(reference, `"group_id":42`, `"group_id":43`, 1)),
		"wrong-kind":      envelope(strings.Replace(reference, knowledgeDocKind, "group_post", 1)),
		"legacy-cap":      strings.Replace(envelope(reference), knowledgeDocCapability, "group-v1", 1),
		"duplicate-doc":   envelope(reference + "," + reference),
		"ambiguous-field": envelope(strings.Replace(reference, `"group_id":42`, `"group_id":43,"group_id":42`, 1)),
		"surplus-body":    envelope(strings.TrimSuffix(reference, "}") + `,"content":"private"}`),
		"bad-revision":    envelope(strings.Replace(reference, `"revision":3`, `"revision":0`, 1)),
		"missing-chunk":   envelope(strings.Replace(reference, `,"chunk":2`, "", 1)),
		"bad-chunk":       envelope(strings.Replace(reference, `"chunk":2`, `"chunk":103`, 1)),
	} {
		t.Run(name, func(t *testing.T) {
			if _, err := decodeIndexedKnowledge([]byte(body), 10, 4, &group, true, 4); err == nil {
				t.Fatal("untrusted index result was accepted")
			}
		})
	}
}

func TestGroupDocumentApprovalFailsClosedOnlyForOptedInRequest(t *testing.T) {
	t.Setenv("AI_B23_KNOWLEDGE_DOC_RETRIEVAL", "same-group-index")
	t.Setenv("AI_B23_KNOWLEDGE_DOC_HISTORY_COMPATIBLE", knowledgeDocCapability)
	t.Setenv("AI_B23_KNOWLEDGE_DOC_GENERATION_APPROVAL_FILE", "")
	ctx := context.Background()
	r := httptest.NewRequest("POST", "/api/v2/ai/conversations/test/knowledge-generate", nil)
	if knowledgeDocumentRequestEnabled(r) {
		t.Fatal("legacy request entered document mode")
	}
	if _, err := prepareKnowledgeDocumentRun(ctx, 42, ai.Selection{}, nil); err != nil {
		t.Fatalf("legacy request failed: %v", err)
	}
	r.Header.Set(knowledgeDocCapabilityHeader, knowledgeDocCapability)
	if !knowledgeDocumentRequestEnabled(r) {
		t.Fatal("capability was not recognized")
	}
	ctx = context.WithValue(ctx, knowledgeDocumentSessionKey{}, knowledgeDocumentSession{})
	if _, err := prepareKnowledgeDocumentRun(ctx, 42, ai.Selection{}, nil); !errors.Is(err, errKnowledgeProvider) {
		t.Fatalf("opted-in request with missing approval should fail closed: %v", err)
	}
}
