package server

import (
	"bytes"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"net/http"
	"os"
	"strings"
)

const (
	b32ContractEpoch       = "b32v1"
	b32PublicCacheControl  = "public, max-age=60, stale-while-revalidate=300"
	b32PrivateCacheControl = "private, no-store"
	b32VaryHeader          = "Authorization, Cookie, Accept-Encoding"
)

// Field order strictly matches alphabetical canonical key order:
// description, id, image, siteName, title, type, updatedAt, url.
type b32OgMetaPayload struct {
	Description string  `json:"description"`
	ID          string  `json:"id"`
	Image       *string `json:"image"`
	SiteName    string  `json:"siteName"`
	Title       string  `json:"title"`
	Type        string  `json:"type"`
	UpdatedAt   string  `json:"updatedAt"`
	URL         string  `json:"url"`
}

type b32OgRecord struct {
	payload    b32OgMetaPayload
	visibility string
}

var b32DefaultRecords = map[string]b32OgRecord{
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

func b32Enabled() bool {
	return os.Getenv("GO_B32_ENABLE") != "0"
}

func canonicalOgJSONGo(payload b32OgMetaPayload) string {
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	_ = enc.Encode(payload)
	return strings.TrimSuffix(buf.String(), "\n")
}

func computeGoETag(payload b32OgMetaPayload) string {
	sum := sha256.Sum256([]byte(canonicalOgJSONGo(payload)))
	hex16 := hex.EncodeToString(sum[:])[:16]
	return `"go-` + b32ContractEpoch + `-` + hex16 + `"`
}

func matchesStrongIfNoneMatchGo(headerVal, expected string) bool {
	if headerVal == "" {
		return false
	}
	for _, part := range strings.Split(headerVal, ",") {
		tag := strings.TrimSpace(part)
		if tag != "" && !strings.HasPrefix(tag, "W/") && tag == expected {
			return true
		}
	}
	return false
}

func b32OgMetaRoute(w http.ResponseWriter, r *http.Request) bool {
	if !b32Enabled() || r.URL.EscapedPath() != "/api/v2/public/og-meta" || r.Method != http.MethodGet {
		return false
	}
	q := r.URL.Query()
	typ := q.Get("type")
	id := strings.TrimSpace(q.Get("id"))
	if (typ != "post" && typ != "user" && typ != "group" && typ != "tag") || id == "" || len(id) > 128 || strings.ContainsAny(id, " \t\r\n") {
		w.Header().Set("Cache-Control", b32PrivateCacheControl)
		respond(w, 422, 42201, "无效 OG 查询参数", nil)
		return true
	}
	rec, ok := b32DefaultRecords[typ+":"+id]
	if !ok || rec.visibility != "public" {
		w.Header().Set("Cache-Control", b32PrivateCacheControl)
		respond(w, 404, 40401, "公开元数据不存在", nil)
		return true
	}

	etag := computeGoETag(rec.payload)
	authenticated := strings.TrimSpace(r.Header.Get("Authorization")) != "" || strings.TrimSpace(r.Header.Get("Cookie")) != ""
	w.Header().Set("Vary", b32VaryHeader)
	w.Header().Set("ETag", etag)
	if authenticated {
		w.Header().Set("Cache-Control", b32PrivateCacheControl)
		respond(w, 200, 200, "success", rec.payload)
		return true
	}

	w.Header().Set("Cache-Control", b32PublicCacheControl)
	if matchesStrongIfNoneMatchGo(r.Header.Get("If-None-Match"), etag) {
		w.WriteHeader(http.StatusNotModified)
		return true
	}
	respond(w, 200, 200, "success", rec.payload)
	return true
}
