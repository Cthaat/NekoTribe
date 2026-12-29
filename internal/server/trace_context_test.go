package server

import (
	"bytes"
	"encoding/json"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"regexp"
	"strings"
	"testing"
)

const testParent = "00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01"

func TestTraceContextPropagationAndRedaction(t *testing.T) {
	var logs bytes.Buffer
	metrics := newTelemetry("")
	metrics.logger = slog.New(traceLogHandler{slog.NewJSONHandler(&logs, nil)})
	app := observedHTTP{metrics, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		trace := traceContextFrom(r.Context())
		if trace.traceID != testParent[3:35] || trace.spanID == testParent[36:52] ||
			r.Header.Get(traceparentHeader) != "00-"+trace.traceID+"-"+trace.spanID+"-01" ||
			requestTelemetryFrom(r.Context()).id != "client.1:test" {
			t.Fatal("incorrect downstream context")
		}
		audit := newAIRunAudit("writing_draft", 1)
		audit.finishResult(r.Context(), true, nil)
		w.WriteHeader(http.StatusAccepted)
	})}
	r := httptest.NewRequest("POST", "/api/v2/ai/conversations/path-marker/generate?token=query-marker", strings.NewReader("private-body-marker"))
	r.Header.Set("X-Request-Id", "client.1:test")
	r.Header.Set("Traceparent", testParent)
	r.Header.Set("Cookie", "sid=cookie-marker")
	r.Header.Set("Authorization", "Bearer token-marker")
	w := httptest.NewRecorder()
	app.ServeHTTP(w, r)
	parent := w.Result().Header.Get("Traceparent")
	if w.Code != 202 || !traceparentV00.MatchString(parent) || parent[3:35] != testParent[3:35] ||
		parent[36:52] == testParent[36:52] || parent[53:] != "01" || w.Header().Get("X-Request-Id") != "client.1:test" ||
		r.Header.Get("Traceparent") != testParent || strings.Contains(logs.String(), "marker") {
		t.Fatal("invalid trace response, modified input or private log data")
	}
	decoder := json.NewDecoder(&logs)
	for _, event := range []string{"ai.run", "http.request.completed"} {
		var entry struct {
			Event     string
			TraceID   string `json:"trace_id"`
			SpanID    string `json:"span_id"`
			RequestID string `json:"request_id"`
		}
		if err := decoder.Decode(&entry); err != nil || entry.Event != event || entry.TraceID != parent[3:35] ||
			entry.SpanID != parent[36:52] || entry.RequestID != "client.1:test" {
			t.Fatalf("missing correlation for %s: %+v %v", event, entry, err)
		}
	}
}

func TestTraceContextRejectsInvalidHeaders(t *testing.T) {
	app := NewHandler(nil, nil, CorsPolicy{})
	uuid := regexp.MustCompile(`^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$`)
	seen := make(map[string]bool)
	for _, values := range [][]string{
		nil, {"00-short"}, {testParent, testParent}, {"01" + testParent[2:]}, {strings.ToUpper(testParent)},
		{"00-" + strings.Repeat("0", 32) + testParent[35:]}, {testParent[:36] + strings.Repeat("0", 16) + "-01"},
		{testParent[:53] + "gg"}, {testParent + "\r\nX-Injected: marker"},
	} {
		r := httptest.NewRequest("GET", "/api/health", nil)
		for _, value := range values {
			r.Header.Add("Traceparent", value)
		}
		r.Header.Set("X-Request-Id", "invalid\r\nX-Injected: marker")
		w := httptest.NewRecorder()
		app.ServeHTTP(w, r)
		h := w.Result().Header
		parent := h.Get("Traceparent")
		if !traceparentV00.MatchString(parent) || parent[3:35] == testParent[3:35] || seen[parent[3:35]] ||
			parent[3:35] == strings.Repeat("0", 32) || parent[36:52] == strings.Repeat("0", 16) ||
			parent[53:] != "00" || !uuid.MatchString(h.Get("X-Request-Id")) || h.Get("X-Injected") != "" {
			t.Fatal("failed to replace invalid correlation headers")
		}
		seen[parent[3:35]] = true
	}
}

func TestTraceContextPreflight(t *testing.T) {
	const origin = "https://app.example.com"
	r := httptest.NewRequest("OPTIONS", "/api/v2/posts", nil)
	r.Header.Set("Origin", origin)
	r.Header.Set("Access-Control-Request-Method", "GET")
	r.Header.Set("Access-Control-Request-Headers", "traceparent, x-request-id")
	w := httptest.NewRecorder()
	NewHandler(nil, nil, CorsPolicy{Origins: []string{origin}}).ServeHTTP(w, r)
	if w.Code != 204 || !strings.Contains(w.Header().Get("Access-Control-Allow-Headers"), "traceparent") ||
		!strings.Contains(w.Header().Get("Access-Control-Expose-Headers"), "traceparent") || !traceparentV00.MatchString(w.Header().Get("Traceparent")) {
		t.Fatal("trace headers unavailable to allowed origin")
	}
}
