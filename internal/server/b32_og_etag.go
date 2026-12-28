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
	"unicode"
	"unicode/utf8"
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

const b32PublicAccount = `u.is_active = 1 AND u.status = 'active'
	AND NOT EXISTS (SELECT 1 FROM n_user_settings s WHERE s.user_id = u.user_id
	                AND (s.profile_visibility IS NULL OR s.profile_visibility <> 'public'))`

const b32PublicPost = `p.visibility = 'public' AND p.is_deleted = 0 AND ` + b32PublicAccount

const b32PublicGroup = `privacy = 'public' AND is_active = 1 AND is_deleted = 0
	AND EXISTS (SELECT 1 FROM n_users u WHERE u.user_id = n_groups.owner_id
	            AND u.is_active = 1 AND u.status = 'active')`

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

	switch typ {
	case "post":
		numID, err := strconv.ParseInt(id, 10, 64)
		if err != nil || numID <= 0 || strconv.FormatInt(numID, 10) != id {
			return out, false
		}
		var contentText, updatedISO, displayName, username sql.NullString
		err = db.QueryRowContext(ctx,
			`SELECT DBMS_LOB.SUBSTR(p.content, 400, 1),
			        TO_CHAR(p.updated_at, 'YYYY-MM-DD"T"HH24:MI:SS"Z"'),
			        u.display_name, u.username
			   FROM n_posts p
			   JOIN n_users u ON u.user_id = p.author_id
			  WHERE p.post_id = :id AND `+b32PublicPost,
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
			return out, false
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
		if err != nil || numID <= 0 || strconv.FormatInt(numID, 10) != id {
			return out, false
		}
		var username, displayName, bio, avatarURL, updatedISO sql.NullString
		err = db.QueryRowContext(ctx,
			`SELECT username, display_name, bio, avatar_url,
			        TO_CHAR(updated_at, 'YYYY-MM-DD"T"HH24:MI:SS"Z"')
			   FROM n_users u
			  WHERE u.user_id = :id AND `+b32PublicAccount,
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
			return out, false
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
				  WHERE group_id = :val AND `+b32PublicGroup,
				sql.Named("val", numID),
			).Scan(&slug, &name, &desc, &avatarURL, &updatedISO)
		} else {
			err = db.QueryRowContext(ctx,
				`SELECT slug, name, description, avatar_url,
				        TO_CHAR(updated_at, 'YYYY-MM-DD"T"HH24:MI:SS"Z"')
				   FROM n_groups
				  WHERE slug = :val AND `+b32PublicGroup,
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
			return out, false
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
			`SELECT t.name, COUNT(*),
			        TO_CHAR(MAX(p.updated_at), 'YYYY-MM-DD"T"HH24:MI:SS"Z"')
			   FROM n_tags t
			   JOIN n_post_tags pt ON pt.tag_id = t.tag_id
			   JOIN n_posts p ON p.post_id = pt.post_id
			   JOIN n_users u ON u.user_id = p.author_id
			  WHERE t.name_lower = LOWER(:name) AND `+b32PublicPost+`
			  GROUP BY t.tag_id, t.name`,
			sql.Named("name", id),
		).Scan(&tagName, &usageCount, &updatedISO)
		if err != nil {
			return out, false
		}
		iso := updatedISO.String
		if iso == "" {
			return out, false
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

func b32OgMetaRouteWithRepo(w http.ResponseWriter, r *http.Request, repository SessionRepository) bool {
	return b32ServePreview(w, r, func(typ, id string) (b32OgMetaPayload, bool) {
		scheme := "https"
		host := (&url.URL{Host: r.Host}).Hostname()
		if r.TLS == nil && (host == "127.0.0.1" || host == "localhost" || host == "::1") {
			scheme = "http"
		}
		return b32ResolveFromOracleGo(r.Context(), repository, scheme+"://"+r.Host, typ, id)
	})
}

func b32ServePreview(w http.ResponseWriter, r *http.Request, resolve func(string, string) (b32OgMetaPayload, bool)) bool {
	if !b32Enabled() || r.URL.EscapedPath() != "/api/v2/public/og-meta" || r.Method != http.MethodGet {
		return false
	}
	w.Header().Set("Cache-Control", b32PrivateCacheControl)
	w.Header().Set("Vary", b32VaryHeader)
	q := r.URL.Query()
	typ := q.Get("type")
	id := q.Get("id")
	if (typ != "post" && typ != "user" && typ != "group" && typ != "tag") || id == "" || len(q["type"]) != 1 || len(q["id"]) != 1 || !utf8.ValidString(id) || utf8.RuneCountInString(id) > 128 ||
		strings.IndexFunc(id, unicode.IsSpace) >= 0 || strings.IndexFunc(id, unicode.IsControl) >= 0 {
		respond(w, 422, 42201, "无效 OG 查询参数", nil)
		return true
	}
	payload, found := resolve(typ, id)
	if !found {
		respond(w, 404, 40401, "公开元数据不存在", nil)
		return true
	}

	etag := computeGoETag(payload)
	authenticated := strings.TrimSpace(r.Header.Get("Authorization")) != "" || strings.TrimSpace(r.Header.Get("Cookie")) != ""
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
