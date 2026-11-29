package server

import (
	"context"
	"database/sql"
	"errors"
	"net/http"
	"strconv"
	"strings"
)

type publicationRef struct {
	id             string
	mediaID, owner int64
	role, scope    string
}

func parsePublishedKey(key string) (p publicationRef, ok bool) {
	fields := strings.Split(key, "/")
	p.scope = "public"
	if len(fields) == 8 && fields[0] == "private" && (fields[1] == "chat" || fields[1] == "post") {
		p.scope = fields[1]
		fields = fields[1:]
	} else if len(fields) != 7 || fields[0] != "posts" {
		return p, false
	}
	if fields[1] != "b13" || fields[2] != "v1" || !uploadUUID.MatchString(fields[5]) {
		return p, false
	}
	p.owner, _ = strconv.ParseInt(fields[3], 10, 64)
	p.mediaID, _ = strconv.ParseInt(fields[4], 10, 64)
	if p.owner < 1 || p.mediaID < 1 || strconv.FormatInt(p.owner, 10) != fields[3] || strconv.FormatInt(p.mediaID, 10) != fields[4] {
		return p, false
	}
	p.role = fields[6]
	p.id = fields[5]
	return p, p.role == "original" || p.scope == "public" && (p.role == "thumb.jpg" || p.role == "medium.jpg")
}
func reservedMediaKey(k string) bool {
	return strings.HasPrefix(k, "posts/b13/") || strings.HasPrefix(k, "private/chat/b13/") || strings.HasPrefix(k, "private/post/b13/")
}
func verifyPublished(ctx context.Context, q mediaQueryRow, cfg LocalStorageConfig, key string) (string, error) {
	p, ok := parsePublishedKey(key)
	if !ok {
		return "", claimError(404)
	}
	var u uploadSession
	var mime, original string
	var thumb, medium sql.NullString
	query := `SELECT s.upload_id,s.media_id,s.owner_id,s.access_scope,s.store_id,s.staging_key,a.storage_key,a.mime_type,a.thumbnail_url,a.medium_storage_key FROM n_media_upload_sessions s JOIN n_media_assets a ON a.media_id=s.media_id AND a.owner_user_id=s.owner_id WHERE s.upload_id=:id AND s.media_id=:media AND s.owner_id=:owner AND s.state='complete' AND a.status='ready'`
	if p.role != "original" {
		query += previewSetSQL
	}
	e := q.QueryRowContext(ctx, query, p.id, p.mediaID, p.owner).Scan(&u.ID, &u.MediaID, &u.Owner, &u.Scope, &u.Store, &u.Stage, &original, &mime, &thumb, &medium)
	if errors.Is(e, sql.ErrNoRows) {
		return "", claimError(404)
	}
	if e != nil || !u.validStore(cfg) || original != u.finalKey() || u.Scope != p.scope {
		return "", claimError(503)
	}
	if p.role == "original" {
		if !uploadMIME.MatchString(mime) {
			return "", claimError(503)
		}
		return mime, nil
	}
	if p.role == "thumb.jpg" && !strings.HasSuffix(thumb.String, "/"+key) || p.role == "medium.jpg" && medium.String != key {
		return "", claimError(404)
	}
	return "image/jpeg", nil
}

type publishedReader interface {
	publishedType(context.Context, LocalStorageConfig, string) (string, error)
}

func (s OracleSessions) publishedType(ctx context.Context, c LocalStorageConfig, k string) (string, error) {
	return verifyPublished(ctx, s.DB, c, k)
}
func serveVerifiedMedia(w http.ResponseWriter, r *http.Request, repo SessionRepository, c LocalStorageConfig, key string, private bool) {
	reader, ok := repo.(publishedReader)
	if !ok {
		storageHTTPError(w, private, 503, "Storage unavailable")
		return
	}
	mime, e := reader.publishedType(r.Context(), c, key)
	if e != nil {
		storageHTTPError(w, private, claimStatus(e), "Media unavailable")
		return
	}
	c.s3.serveWithType(w, r, key, private, mime)
}
