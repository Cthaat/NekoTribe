package server

import (
	"net/http"
	"net/http/httptest"
	"testing"
)

func TestSecurityHeaderDefaults(t *testing.T) {
	app := NewHandlerWithConfig(nil, nil, CorsPolicy{}, RefreshConfig{Admission: &admissionStub{}})
	for _, tc := range []struct {
		method, path string
		status       int
		cache        string
	}{
		{"GET", "/api/health", 200, ""},
		{"OPTIONS", "/api/v2/auth/tokens", 204, "private, no-store"},
		{"POST", "/api/v2/auth/tokens", 429, "private, no-store"},
		{"GET", "/api/v2/users/me", 429, "private, no-store"},
	} {
		w := httptest.NewRecorder()
		app.ServeHTTP(w, httptest.NewRequest(tc.method, tc.path, nil))
		h := w.Result().Header
		if w.Code != tc.status || h.Get("X-Content-Type-Options") != "nosniff" ||
			h.Get("Referrer-Policy") != "same-origin" || h.Get("Cache-Control") != tc.cache {
			t.Errorf("%s %s got %d %v", tc.method, tc.path, w.Code, h)
		}
	}
}

func TestSecurityHeaderPublicPreview(t *testing.T) {
	t.Setenv("GO_B32_ENABLE", "1")
	app := observedHTTP{newTelemetry(""), http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b32ServePreview(w, r, func(typ, id string) (b32OgMetaPayload, bool) {
			record := b32TestRecords[typ+":"+id]
			return record.payload, record.visibility == "public"
		})
	})}
	w := httptest.NewRecorder()
	app.ServeHTTP(w, httptest.NewRequest("GET", "/api/v2/public/og-meta?type=post&id=101", nil))
	if w.Code != 200 || w.Result().Header.Get("Cache-Control") != b32PublicCacheControl {
		t.Fatal("public preview lost its cache policy")
	}
}
