package server

import (
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
)

type b32OgRecord struct {
	payload    b32OgMetaPayload
	visibility string
}

var b32TestRecords = map[string]b32OgRecord{
	"post:101": {
		visibility: "public",
		payload: b32OgMetaPayload{
			Description: "Public post description for OG meta preview.",
			ID:          "101",
			Image:       strPtr("https://cdn.nekotribe.example/media/post-101.png"),
			SiteName:    "NekoTribe",
			Title:       "Hello NekoTribe Public Post",
			Type:        "post",
			UpdatedAt:   "2026-12-01T00:00:00Z",
			URL:         "https://nekotribe.example/posts/101",
		},
	},
	"tag:rust": {
		visibility: "public",
		payload: b32OgMetaPayload{
			Description: "Topic #rust discussions and community showcases.",
			ID:          "rust",
			Image:       nil,
			SiteName:    "NekoTribe",
			Title:       "#rust",
			Type:        "tag",
			UpdatedAt:   "2026-12-01T00:00:00Z",
			URL:         "https://nekotribe.example/tags/rust",
		},
	},
	"post:private-999": {
		visibility: "private",
		payload: b32OgMetaPayload{
			Description: "Must never leak",
			ID:          "private-999",
			Image:       strPtr("https://cdn.nekotribe.example/private/secret.png"),
			SiteName:    "NekoTribe",
			Title:       "Secret Draft",
			Type:        "post",
			UpdatedAt:   "2026-12-01T00:00:00Z",
			URL:         "https://nekotribe.example/posts/private-999",
		},
	},
}

func strPtr(v string) *string { return &v }

func TestB32OgMetaDefaultOffGate(t *testing.T) {
	t.Setenv("GO_B32_ENABLE", "0")
	codec, _ := fixture(t)
	req := httptest.NewRequest("GET", "/api/v2/public/og-meta?type=post&id=101", nil)
	w := httptest.NewRecorder()
	NewHandler(codec, store(), CorsPolicy{}).ServeHTTP(w, req)
	if w.Code != 404 {
		t.Fatalf("expected 404 when disabled, got %d", w.Code)
	}
}

func TestB32OgMetaStrongETagIsolationAndCacheHeaders(t *testing.T) {
	t.Setenv("GO_B32_ENABLE", "1")
	handler := http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		b32ServePreview(w, r, func(typ, id string) (b32OgMetaPayload, bool) {
			record, ok := b32TestRecords[typ+":"+id]
			return record.payload, ok && record.visibility == "public"
		})
	})

	// 1. Unauthenticated 200 + strong Go-prefixed ETag + public Cache-Control
	req := httptest.NewRequest("GET", "/api/v2/public/og-meta?type=post&id=101", nil)
	w := httptest.NewRecorder()
	handler.ServeHTTP(w, req)
	if w.Code != 200 {
		t.Fatalf("expected 200, got %d (%s)", w.Code, w.Body.String())
	}
	if w.Header().Get("ETag") != `"go-b32v1-179ec5084f6626f4"` {
		t.Fatalf("unexpected ETag: %q", w.Header().Get("ETag"))
	}
	if w.Header().Get("Cache-Control") != "public, max-age=60, stale-while-revalidate=300" {
		t.Fatalf("unexpected Cache-Control: %q", w.Header().Get("Cache-Control"))
	}
	if w.Header().Get("Vary") != "Authorization, Cookie, Accept-Encoding" {
		t.Fatalf("unexpected Vary: %q", w.Header().Get("Vary"))
	}

	// Tag vector with null image
	reqTag := httptest.NewRequest("GET", "/api/v2/public/og-meta?type=tag&id=rust", nil)
	wTag := httptest.NewRecorder()
	handler.ServeHTTP(wTag, reqTag)
	if wTag.Header().Get("ETag") != `"go-b32v1-f0fc9d65b4c527ec"` {
		t.Fatalf("unexpected tag ETag: %q", wTag.Header().Get("ETag"))
	}

	// 2. Same backend ETag -> 304
	req304 := httptest.NewRequest("GET", "/api/v2/public/og-meta?type=post&id=101", nil)
	req304.Header.Set("If-None-Match", `"go-b32v1-179ec5084f6626f4"`)
	w304 := httptest.NewRecorder()
	handler.ServeHTTP(w304, req304)
	if w304.Code != 304 || w304.Body.Len() != 0 {
		t.Fatalf("expected 304 empty body, got %d len=%d", w304.Code, w304.Body.Len())
	}

	// 3. Cross-backend ETag (nuxt / rust) or weak ETag -> 200
	for _, mismatch := range []string{
		`"nuxt-b32v1-179ec5084f6626f4"`,
		`"rust-b32v1-179ec5084f6626f4"`,
		`W/"go-b32v1-179ec5084f6626f4"`,
	} {
		r := httptest.NewRequest("GET", "/api/v2/public/og-meta?type=post&id=101", nil)
		r.Header.Set("If-None-Match", mismatch)
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, r)
		if rec.Code != 200 {
			t.Fatalf("expected 200 for mismatch %s, got %d", mismatch, rec.Code)
		}
	}

	// 4. Authorization or Cookie forces private, no-store & never 304
	for _, hdr := range [][2]string{
		{"Authorization", "Bearer tok"},
		{"Cookie", "access_token=abc"},
	} {
		r := httptest.NewRequest("GET", "/api/v2/public/og-meta?type=post&id=101", nil)
		r.Header.Set(hdr[0], hdr[1])
		r.Header.Set("If-None-Match", `"go-b32v1-179ec5084f6626f4"`)
		rec := httptest.NewRecorder()
		handler.ServeHTTP(rec, r)
		if rec.Code != 200 || rec.Header().Get("Cache-Control") != "private, no-store" {
			t.Fatalf("expected 200 private, no-store for %s, got %d %q", hdr[0], rec.Code, rec.Header().Get("Cache-Control"))
		}
	}

	// 5. Private post returns 404 without leaking secret
	reqPriv := httptest.NewRequest("GET", "/api/v2/public/og-meta?type=post&id=private-999", nil)
	wPriv := httptest.NewRecorder()
	handler.ServeHTTP(wPriv, reqPriv)
	if wPriv.Code != 404 || strings.Contains(wPriv.Body.String(), "Secret") {
		t.Fatalf("expected 404 sanitized for private post, got %d %s", wPriv.Code, wPriv.Body.String())
	}
}

func TestB32NoFixtureFallbackWithoutOracle(t *testing.T) {
	t.Setenv("GO_B32_ENABLE", "1")
	codec, _ := fixture(t)
	handler := NewHandler(codec, store(), CorsPolicy{})
	for _, query := range []string{"type=post&id=101", "type=tag&id=rust"} {
		req := httptest.NewRequest("GET", "/api/v2/public/og-meta?"+query, nil)
		req.Header.Set("If-None-Match", `"go-b32v1-179ec5084f6626f4"`)
		w := httptest.NewRecorder()
		handler.ServeHTTP(w, req)
		if w.Code != 404 || w.Header().Get("ETag") != "" || w.Header().Get("Cache-Control") != "private, no-store" || strings.Contains(w.Body.String(), "nekotribe.example") {
			t.Fatalf("unexpected preview for %s: %d %s", query, w.Code, w.Body.String())
		}
	}
}

func TestB32CheckVisibilityBeforeETag(t *testing.T) {
	t.Setenv("GO_B32_ENABLE", "1")
	payload := b32TestRecords["post:101"].payload
	payload.Description = "实际内容"
	visible := true
	resolve := func(typ, id string) (b32OgMetaPayload, bool) {
		return payload, visible && typ == "post" && id == "101"
	}
	request := func(tag string) *httptest.ResponseRecorder {
		r := httptest.NewRequest("GET", "/api/v2/public/og-meta?type=post&id=101", nil)
		r.Header.Set("If-None-Match", tag)
		w := httptest.NewRecorder()
		b32ServePreview(w, r, resolve)
		return w
	}
	first := request("")
	tag := first.Header().Get("ETag")
	if !strings.Contains(first.Body.String(), "实际内容") || tag == "" || request(tag).Code != 304 {
		t.Fatal("expected the resolved public record")
	}
	payload.Description = "已编辑"
	edited := request(tag)
	if edited.Code != 200 || edited.Header().Get("ETag") == tag {
		t.Fatal("stale preview after edit")
	}
	visible = false
	hidden := request(edited.Header().Get("ETag"))
	if hidden.Code != 404 || hidden.Header().Get("ETag") != "" || strings.Contains(hidden.Body.String(), "已编辑") {
		t.Fatal("revoked record survived conditional request")
	}
}
