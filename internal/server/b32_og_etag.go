// b32_og_etag.go 实现 B3.2 公开 Open Graph（OG）元数据端点 `/api/v2/public/og-meta`：
// 对公开记录按字典序规范 JSON 计算强 ETag，对匿名流量返回公开缓存头并支持强 If-None-Match 304 协商，
// 对携带鉴权头（Authorization/Cookie）或非公开/无效参数的请求强制 `private, no-store` 以杜绝缓存投毒与隐私泄露。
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

// B3.2 OG 契约版本纪元与公开/私有缓存策略响应头常量。
const (
	b32ContractEpoch       = "b32v1"
	b32PublicCacheControl  = "public, max-age=60, stale-while-revalidate=300"
	b32PrivateCacheControl = "private, no-store"
	b32VaryHeader          = "Authorization, Cookie, Accept-Encoding"
)

// b32OgMetaPayload 表示公开 OG 元数据响应载荷；结构体字段顺序严格按 JSON 键名 ASCII 字典序排列，
// 以确保序列化产物天然为规范 JSON，用于跨运行时稳定计算强 ETag。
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

// b32OgRecord 将 OG 载荷与其可见性绑定，路由层仅放行 visibility=="public" 的记录。
type b32OgRecord struct {
	payload    b32OgMetaPayload
	visibility string
}

// b32DefaultRecords 内置用于 B3.2 契约验证的公开与私密样例 OG 记录（key 格式为 "{type}:{id}"）。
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

// strPtr 返回字符串指针，用于初始化可为空的 Image 字段。
func strPtr(v string) *string { return &v }

// b32Enabled 检查 B3.2 OG 元数据路由开关（默认开启，GO_B32_ENABLE=0 时关闭）。
func b32Enabled() bool {
	return os.Getenv("GO_B32_ENABLE") != "0"
}

// canonicalOgJSONGo 关闭 HTML 转义（避免 `<`、`>`、`&` 被转义）编码 OG 载荷，去除 Encoder 末尾换行符生成规范 JSON。
func canonicalOgJSONGo(payload b32OgMetaPayload) string {
	var buf bytes.Buffer
	enc := json.NewEncoder(&buf)
	enc.SetEscapeHTML(false)
	_ = enc.Encode(payload)
	return strings.TrimSuffix(buf.String(), "\n")
}

// computeGoETag 基于规范 JSON 的 SHA-256 前 16 位十六进制生成带运行时与契约纪元前缀的强 ETag。
func computeGoETag(payload b32OgMetaPayload) string {
	sum := sha256.Sum256([]byte(canonicalOgJSONGo(payload)))
	hex16 := hex.EncodeToString(sum[:])[:16]
	return `"go-` + b32ContractEpoch + `-` + hex16 + `"`
}

// matchesStrongIfNoneMatchGo 按强比较规则解析 If-None-Match 请求头：
// 显式跳过 `W/` 弱 ETag，仅在存在与 expected 完全相等的强实体标签时返回 true。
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

// b32OgMetaRoute 处理 `GET /api/v2/public/og-meta`：
// 校验 type/id 参数与记录公开性，随后区分鉴权请求（不缓存且直接返回 200）与匿名请求（可公有缓存并支持 304）。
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
	// 非 public 记录统一返回 404 且标记不可缓存，防止私密草稿元数据外泄。
	if !ok || rec.visibility != "public" {
		w.Header().Set("Cache-Control", b32PrivateCacheControl)
		respond(w, 404, 40401, "公开元数据不存在", nil)
		return true
	}

	etag := computeGoETag(rec.payload)
	// 只要请求携带 Authorization 或 Cookie，即视作用户态请求，禁止共享缓存并跳过 304 短路。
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
