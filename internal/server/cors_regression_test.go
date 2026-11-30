package server

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

func TestCORSActualRequestsIgnorePreflightOnlyHeaders(t *testing.T) {
	codec, tokens := fixture(t)
	s := store()
	ts := httptest.NewServer(NewHandler(codec, s, CorsPolicy{Origins: []string{"https://app.example"}}))
	defer ts.Close()
	r, _ := http.NewRequest("DELETE", ts.URL+"/api/v2/auth/sessions/peer", nil)
	r.Header.Set("Origin", "https://app.example")
	r.Header.Set("Authorization", tokens["access-hs256"])
	r.Header.Set("Access-Control-Request-Method", "TRACE")
	r.Header.Set("Access-Control-Request-Headers", "x-disallowed")
	resp, e := ts.Client().Do(r)
	if e != nil {
		t.Fatal(e)
	}
	defer resp.Body.Close()
	if resp.StatusCode != 200 || resp.Header.Get("Access-Control-Allow-Origin") != "https://app.example" {
		t.Fatalf("actual request lost CORS: %d %v", resp.StatusCode, resp.Header)
	}
}
func TestCORSRejectsNonSerializedOrigins(t *testing.T) {
	for _, origin := range []string{"https://app.example?", "https://app.example#", "http://localhost:", "http://localhost:65536", "http://localhost:08080"} {
		if normalizeOrigin(origin) != "" {
			t.Errorf("accepted nonserialized origin %s", origin)
		}
	}
}
func TestCORSExplicitEmptyPrefixOverridesFallback(t *testing.T) {
	env := validEnv()
	env["NUXT_CORS_ALLOW_LOCALHOST_ORIGINS"] = ""
	env["CORS_ALLOW_LOCALHOST_ORIGINS"] = "true"
	env["NODE_ENV"] = "development"
	c, e := LoadConfig(func(k string) (string, bool) { v, ok := env[k]; return v, ok })
	if e != nil {
		t.Fatal(e)
	}
	if c.Cors.Localhost {
		t.Fatal("empty prefixed setting must override fallback")
	}
}

func TestCORSScopeForKnowledgeDocumentCapability(t *testing.T) {
	const allowed = "https://app.example"
	const denied = "https://other.example"
	const base = "/api/v2/ai/conversations/1709d744-604c-4e15-b9b9-13ac208d7d83/"
	for _, tc := range []struct {
		name, origin, method, path, history, retrieval string
		permit                                         bool
	}{
		{"history", allowed, "GET", base + "messages", knowledgeDocCapability, "", true},
		{"index generation", allowed, "POST", base + "knowledge-generate", knowledgeDocCapability, "same-group-index", true},
		{"Oracle generation", allowed, "POST", base + "knowledge-generate", knowledgeDocCapability, "same-group-oracle", true},
		{"unauthorized origin", denied, "GET", base + "messages", knowledgeDocCapability, "same-group-index", false},
		{"unauthorized generation", denied, "POST", base + "knowledge-generate", knowledgeDocCapability, "same-group-index", false},
		{"default disabled", allowed, "GET", base + "messages", "", "", false},
		{"missing history support", allowed, "POST", base + "knowledge-generate", "", "same-group-index", false},
		{"history only", allowed, "POST", base + "knowledge-generate", knowledgeDocCapability, "", false},
		{"unknown retrieval mode", allowed, "POST", base + "knowledge-generate", knowledgeDocCapability, "unknown", false},
		{"user message write", allowed, "POST", base + "messages", knowledgeDocCapability, "same-group-index", false},
		{"unrelated generation", allowed, "POST", base + "generate", knowledgeDocCapability, "same-group-index", false},
		{"unrelated route", allowed, "GET", "/api/v2/users/me", knowledgeDocCapability, "same-group-index", false},
		{"invalid conversation", allowed, "GET", "/api/v2/ai/conversations/not-a-uuid/messages", knowledgeDocCapability, "", false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			t.Setenv("AI_B23_KNOWLEDGE_DOC_HISTORY_COMPATIBLE", tc.history)
			t.Setenv("AI_B23_KNOWLEDGE_DOC_RETRIEVAL", tc.retrieval)
			handler := NewHandler(nil, nil, CorsPolicy{Origins: []string{allowed}})
			request := httptest.NewRequest(http.MethodOptions, tc.path, nil)
			request.Header.Set("Origin", tc.origin)
			request.Header.Set("Access-Control-Request-Method", tc.method)
			request.Header.Set("Access-Control-Request-Headers", "Authorization, "+knowledgeDocCapabilityHeader)
			response := httptest.NewRecorder()
			handler.ServeHTTP(response, request)
			if !tc.permit {
				if response.Code != http.StatusForbidden || response.Header().Get("Access-Control-Allow-Origin") != "" ||
					response.Header().Get("Access-Control-Allow-Headers") != "" {
					t.Fatalf("unexpected CORS response: %d %v", response.Code, response.Header())
				}
				return
			}
			headers := strings.Split(strings.ToLower(response.Header().Get("Access-Control-Allow-Headers")), ",")
			if response.Code != http.StatusNoContent || response.Header().Get("Access-Control-Allow-Origin") != allowed ||
				response.Header().Get("Access-Control-Allow-Credentials") != "true" ||
				!contains(headers, "authorization") || !contains(headers, strings.ToLower(knowledgeDocCapabilityHeader)) {
				t.Fatalf("missing scoped CORS permission: %d %v", response.Code, response.Header())
			}
		})
	}
}
