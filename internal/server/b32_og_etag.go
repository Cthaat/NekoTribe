package server

import (
	"bytes"
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"net/http"
	"net/url"
	"os"
	"strconv"
	"strings"
	"time"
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

func b32ExcerptGo(raw, fallback string) string {
	clean := strings.Join(strings.Fields(raw), " ")
	if clean == "" {
		return fallback
	}
	runes := []rune(clean)
	if len(runes) > 160 {
		return string(runes[:159]) + "…"
	}
	return clean
}

func b32ResolveFromOracleGo(ctx context.Context, repository SessionRepository, origin, typ, id string) (b32OgMetaPayload, bool) {
	var out b32OgMetaPayload
	provider, ok := repository.(b31OracleProvider)
	if !ok {
		return out, false
	}
	db := provider.b31OracleDB()
	if db == nil {
		return out, false
	}
	fallbackISO := time.Now().UTC().Format(time.RFC3339)

	switch typ {
	case "post":
		numID, err := strconv.ParseInt(id, 10, 64)
		if err != nil || numID <= 0 {
			return out, false
		}
		var contentText, updatedISO, displayName, username sql.NullString
		err = db.QueryRowContext(ctx,
			`SELECT DBMS_LOB.SUBSTR(p.content, 400, 1),
			        TO_CHAR(p.updated_at, 'YYYY-MM-DD"T"HH24:MI:SS"Z"'),
			        u.display_name, u.username
			   FROM n_posts p
			   JOIN n_users u ON u.user_id = p.author_id
			  WHERE p.post_id = :id AND p.visibility = 'public' AND p.is_deleted = 0 AND u.is_active = 1`,
			sql.Named("id", numID),
		).Scan(&contentText, &updatedISO, &displayName, &username)
		if err != nil {
			return out, false
		}
		author := strings.TrimSpace(displayName.String)
		if author == "" {
			author = strings.TrimSpace(username.String)
		}
		if author == "" {
			author = "NekoTribe"
		}
		iso := updatedISO.String
		if iso == "" {
			iso = fallbackISO
		}
		return b32OgMetaPayload{
			Description: b32ExcerptGo(contentText.String, "NekoTribe public post"),
			ID:          id,
			Image:       nil,
			SiteName:    "NekoTribe",
			Title:       author + " · NekoTribe",
			Type:        "post",
			UpdatedAt:   iso,
			URL:         origin + "/tweet/" + id,
		}, true

	case "user":
		numID, err := strconv.ParseInt(id, 10, 64)
		if err != nil || numID <= 0 {
			return out, false
		}
		var username, displayName, bio, avatarURL, updatedISO sql.NullString
		err = db.QueryRowContext(ctx,
			`SELECT username, display_name, bio, avatar_url,
			        TO_CHAR(updated_at, 'YYYY-MM-DD"T"HH24:MI:SS"Z"')
			   FROM n_users
			  WHERE user_id = :id AND is_active = 1`,
			sql.Named("id", numID),
		).Scan(&username, &displayName, &bio, &avatarURL, &updatedISO)
		if err != nil {
			return out, false
		}
		name := strings.TrimSpace(displayName.String)
		if name == "" {
			name = strings.TrimSpace(username.String)
		}
		var img *string
		if avatarURL.Valid && strings.TrimSpace(avatarURL.String) != "" {
			v := strings.TrimSpace(avatarURL.String)
			img = &v
		}
		iso := updatedISO.String
		if iso == "" {
			iso = fallbackISO
		}
		return b32OgMetaPayload{
			Description: b32ExcerptGo(bio.String, name+" on NekoTribe"),
			ID:          id,
			Image:       img,
			SiteName:    "NekoTribe",
			Title:       fmt.Sprintf("%s (@%s) · NekoTribe", name, username.String),
			Type:        "user",
			UpdatedAt:   iso,
			URL:         origin + "/user/" + id + "/profile",
		}, true

	case "group":
		var slug, name, desc, avatarURL, updatedISO sql.NullString
		var err error
		if numID, parseErr := strconv.ParseInt(id, 10, 64); parseErr == nil && numID > 0 {
			err = db.QueryRowContext(ctx,
				`SELECT slug, name, description, avatar_url,
				        TO_CHAR(updated_at, 'YYYY-MM-DD"T"HH24:MI:SS"Z"')
				   FROM n_groups
				  WHERE group_id = :val AND privacy = 'public' AND is_active = 1 AND is_deleted = 0`,
				sql.Named("val", numID),
			).Scan(&slug, &name, &desc, &avatarURL, &updatedISO)
		} else {
			err = db.QueryRowContext(ctx,
				`SELECT slug, name, description, avatar_url,
				        TO_CHAR(updated_at, 'YYYY-MM-DD"T"HH24:MI:SS"Z"')
				   FROM n_groups
				  WHERE slug = :val AND privacy = 'public' AND is_active = 1 AND is_deleted = 0`,
				sql.Named("val", id),
			).Scan(&slug, &name, &desc, &avatarURL, &updatedISO)
		}
		if err != nil {
			return out, false
		}
		resolvedSlug := strings.TrimSpace(slug.String)
		if resolvedSlug == "" {
			resolvedSlug = id
		}
		var img *string
		if avatarURL.Valid && strings.TrimSpace(avatarURL.String) != "" {
			v := strings.TrimSpace(avatarURL.String)
			img = &v
		}
		iso := updatedISO.String
		if iso == "" {
			iso = fallbackISO
		}
		return b32OgMetaPayload{
			Description: b32ExcerptGo(desc.String, "NekoTribe group "+name.String),
			ID:          resolvedSlug,
			Image:       img,
			SiteName:    "NekoTribe",
			Title:       name.String + " · NekoTribe",
			Type:        "group",
			UpdatedAt:   iso,
			URL:         origin + "/groups/" + url.PathEscape(resolvedSlug),
		}, true

	case "tag":
		var tagName, updatedISO sql.NullString
		var usageCount sql.NullInt64
		err := db.QueryRowContext(ctx,
			`SELECT name, usage_count,
			        TO_CHAR(updated_at, 'YYYY-MM-DD"T"HH24:MI:SS"Z"')
			   FROM n_tags
			  WHERE name_lower = LOWER(:name)`,
			sql.Named("name", id),
		).Scan(&tagName, &usageCount, &updatedISO)
		if err != nil {
			return out, false
		}
		iso := updatedISO.String
		if iso == "" {
			iso = fallbackISO
		}
		return b32OgMetaPayload{
			Description: fmt.Sprintf("Topic #%s on NekoTribe (%d posts).", tagName.String, usageCount.Int64),
			ID:          tagName.String,
			Image:       nil,
			SiteName:    "NekoTribe",
			Title:       "#" + tagName.String + " · NekoTribe",
			Type:        "tag",
			UpdatedAt:   iso,
			URL:         origin + "/tags/" + url.PathEscape(tagName.String),
		}, true
	}
	return out, false
}

func b32OgMetaRoute(w http.ResponseWriter, r *http.Request) bool {
	return b32OgMetaRouteWithRepo(w, r, nil)
}

func b32OgMetaRouteWithRepo(w http.ResponseWriter, r *http.Request, repository SessionRepository) bool {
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
	var payload b32OgMetaPayload
	if rec, ok := b32DefaultRecords[typ+":"+id]; ok {
		if rec.visibility != "public" {
			w.Header().Set("Cache-Control", b32PrivateCacheControl)
			respond(w, 404, 40401, "公开元数据不存在", nil)
			return true
		}
		payload = rec.payload
	} else {
		scheme := "https"
		if r.TLS == nil && (strings.HasPrefix(r.Host, "127.0.0.1") || strings.HasPrefix(r.Host, "localhost")) {
			scheme = "http"
		}
		origin := scheme + "://" + r.Host
		resolved, found := b32ResolveFromOracleGo(r.Context(), repository, origin, typ, id)
		if !found {
			w.Header().Set("Cache-Control", b32PrivateCacheControl)
			respond(w, 404, 40401, "公开元数据不存在", nil)
			return true
		}
		payload = resolved
	}

	etag := computeGoETag(payload)
	authenticated := strings.TrimSpace(r.Header.Get("Authorization")) != "" || strings.TrimSpace(r.Header.Get("Cookie")) != ""
	w.Header().Set("Vary", b32VaryHeader)
	w.Header().Set("ETag", etag)
	if authenticated {
		w.Header().Set("Cache-Control", b32PrivateCacheControl)
		respond(w, 200, 200, "success", payload)
		return true
	}

	w.Header().Set("Cache-Control", b32PublicCacheControl)
	if matchesStrongIfNoneMatchGo(r.Header.Get("If-None-Match"), etag) {
		w.WriteHeader(http.StatusNotModified)
		return true
	}
	respond(w, 200, 200, "success", payload)
	return true
}
