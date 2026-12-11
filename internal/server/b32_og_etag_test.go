package server

import (
	"net/http/httptest"
	"strings"
	"testing"
)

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
	codec, _ := fixture(t)
	handler := NewHandler(codec, store(), CorsPolicy{})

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
