package server

import (
	"bytes"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http"
	"net/http/httptest"
	"strconv"
	"strings"
	"testing"
)

var admissionCases = []struct {
	method, path string
	tier         admissionTier
	closed       bool
}{
	{"POST", "auth/tokens", admissionTier{"auth", 10, 60}, true},
	{"POST", "ai/conversations/abc/generate", admissionTier{"ai", 10, 60}, true},
	{"GET", "users/me/export", admissionTier{"transfer", 10, 60}, false},
	{"POST", "posts", admissionTier{"write", 40, 10}, false},
	{"GET", "posts", admissionTier{"read", 100, 10}, false},
}

func requireAdmissionError(t *testing.T, w *httptest.ResponseRecorder, status, code int) {
	t.Helper()
	var body struct {
		StatusCode int
		Data       struct{ Code int }
	}
	if w.Code != status || json.Unmarshal(w.Body.Bytes(), &body) != nil ||
		body.StatusCode != status || body.Data.Code != code {
		t.Fatalf("unexpected response %d %s", w.Code, w.Body)
	}
}

func TestRateLimitTierDenials(t *testing.T) {
	for _, tc := range admissionCases {
		t.Run(tc.tier.name, func(t *testing.T) {
			store := &admissionStub{result: admissionResult{ttlMS: 1001}}
			app := NewHandlerWithConfig(nil, nil, CorsPolicy{}, RefreshConfig{Admission: store})
			r := httptest.NewRequest(tc.method, "/api/v2/"+tc.path+"?limit=2", nil)
			w := httptest.NewRecorder()
			app.ServeHTTP(w, r)
			requireAdmissionError(t, w, 429, 42901)
			if store.calls != 1 || store.tier != tc.tier {
				t.Fatalf("admission calls=%d tier=%+v", store.calls, store.tier)
			}
			for name, want := range map[string]string{
				"RateLimit-Limit": strconv.FormatInt(tc.tier.limit, 10), "RateLimit-Remaining": "0",
				"RateLimit-Reset": "2", "Retry-After": "2",
			} {
				if got := w.Header().Get(name); got != want {
					t.Errorf("%s=%q, want %q", name, got, want)
				}
			}
		})
	}
}

func TestAdmissionRedisFailure(t *testing.T) {
	for _, tc := range admissionCases {
		t.Run(tc.tier.name, func(t *testing.T) {
			store := &admissionStub{err: errors.New("redis-private-marker")}
			var logs bytes.Buffer
			metrics := newTelemetry(testMetricsToken)
			metrics.logger = slog.New(slog.NewJSONHandler(&logs, nil))
			app := observedHTTP{metrics, http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if !rejectAtAdmission(w, r, RefreshConfig{Admission: store}, tc.path) {
					w.WriteHeader(http.StatusNoContent)
				}
			})}
			r := httptest.NewRequest(tc.method, "/api/v2/"+tc.path+"?secret=query-marker", nil)
			r.Header.Set("Authorization", "Bearer token-marker")
			w := httptest.NewRecorder()
			app.ServeHTTP(w, r)
			retry, action := "", "fail-open"
			if tc.closed {
				retry, action = "1", "fail-closed"
				requireAdmissionError(t, w, 503, 50301)
			} else if w.Code != http.StatusNoContent {
				t.Fatal("request did not reach handler")
			}
			if store.calls != 1 || store.tier != tc.tier || w.Header().Get("RateLimit-Limit") != "" || w.Header().Get("Retry-After") != retry {
				t.Fatal("unexpected bucket or quota headers during outage")
			}
			scrape := testScrape(app, "Bearer "+testMetricsToken)
			requireMetricLines(t, scrape.Body.String(), `nekotribe_redis_operations_total{result="degraded"} 1`)
			log := logs.String()
			if !strings.Contains(log, `"level":"WARN"`) || !strings.Contains(log, `"event":"redis:unavailable"`) ||
				!strings.Contains(log, `"tier":"`+tc.tier.name+`"`) || !strings.Contains(log, `"action":"`+action+`"`) ||
				strings.Contains(log, "marker") || strings.Contains(log, store.key) || strings.Contains(w.Body.String(), "marker") {
				t.Fatal("missing or unsafe outage diagnostics")
			}
		})
	}
}

func TestAdmissionUnconfiguredHandler(t *testing.T) {
	for _, tc := range admissionCases {
		r := httptest.NewRequest(tc.method, "/api/v2/"+tc.path, nil)
		w := httptest.NewRecorder()
		if rejectAtAdmission(w, r, RefreshConfig{}, tc.path) || w.Header().Get("RateLimit-Limit") != "" {
			t.Fatalf("unexpected general admission for %s", tc.path)
		}
	}
	r := httptest.NewRequest("POST", aiTranslationPath, nil)
	w := httptest.NewRecorder()
	if !applyAdmission(w, r, RefreshConfig{}, aiAdmissionTier, aiTranslationPath) {
		t.Fatal("dedicated AI admission must require a store")
	}
	requireAdmissionError(t, w, 503, 50301)
}

func TestAdmissionUninitializedStore(t *testing.T) {
	for _, store := range []admissionStore{(*RedisOTPSendLimiter)(nil), &RedisOTPSendLimiter{}} {
		for _, path := range []string{"auth/otp", "ai/media/describe", "users/me/ai-provider/test"} {
			r := httptest.NewRequest("POST", "/api/v2/"+path, nil)
			w := httptest.NewRecorder()
			NewHandlerWithConfig(nil, nil, CorsPolicy{}, RefreshConfig{Admission: store}).ServeHTTP(w, r)
			requireAdmissionError(t, w, 503, 50301)
		}
	}
}
