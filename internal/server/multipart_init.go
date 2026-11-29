package server

import (
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"mime"
	"net/http"
	"regexp"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/Cthaat/NekoTribe/backend-go/internal/auth"
)

var uploadUUID = regexp.MustCompile("^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$")
var uploadMIME = regexp.MustCompile("^[a-z0-9!#$&^_.+-]+/[a-z0-9!#$&^_.+-]+$")
var uploadSHA = regexp.MustCompile("^[0-9a-f]{64}$")
var storeIDPattern = regexp.MustCompile("^[a-z0-9][a-z0-9._-]{0,63}$")

type claimError int

func (e claimError) Error() string { return "multipart claim unavailable" }
func claimStatus(err error) int {
	var e claimError
	if errors.As(err, &e) {
		return int(e)
	}
	return 503
}

type uploadSession struct {
	ID, Name, MIME, Digest, Scope, Alt, Description string
	Store, Stage, Provider, State, Fingerprint      string
	Owner, Size, MediaID, Epoch                     int64
	Expires                                         time.Time
}

func (u uploadSession) stem() string { return fmt.Sprintf("b13/v1/%d/%d/%s", u.Owner, u.MediaID, u.ID) }
func (u uploadSession) validStore(cfg LocalStorageConfig) bool {
	return cfg.s3 != nil && storeIDPattern.MatchString(cfg.storeID) && u.Store == cfg.storeID && uploadUUID.MatchString(u.ID) && u.Owner > 0 && u.MediaID > 0 && u.Stage == "temp/"+u.stem()+"/source"
}
func (u uploadSession) finalKey() string {
	if u.Scope == "public" {
		return "posts/" + u.stem() + "/original"
	}
	return "private/" + u.Scope + "/" + u.stem() + "/original"
}
func uploadBody(r *http.Request) (map[string]json.RawMessage, bool) {
	typ, _, e := mime.ParseMediaType(r.Header.Get("Content-Type"))
	if e != nil || typ != "application/json" || r.URL.RawQuery != "" {
		return nil, false
	}
	b, e := io.ReadAll(io.LimitReader(r.Body, 131073))
	if e != nil || len(b) > 131072 || !utf8.Valid(b) || !validJSONSurrogates(b) {
		return nil, false
	}
	var fields map[string]json.RawMessage
	if json.Unmarshal(b, &fields) != nil || fields == nil {
		return nil, false
	}
	return fields, true
}
func uploadInitFields(f map[string]json.RawMessage) (u uploadSession, ok bool) {
	fields := map[string]*string{"file_name": &u.Name, "mime_type": &u.MIME, "sha256": &u.Digest, "access_scope": &u.Scope, "alt_text": &u.Alt, "description": &u.Description}
	for k, v := range f {
		if k == "file_size" {
			if json.Unmarshal(v, &u.Size) != nil {
				return u, false
			}
			continue
		}
		dst, known := fields[k]
		if !known || bytes.Equal(v, []byte("null")) || json.Unmarshal(v, dst) != nil {
			return u, false
		}
	}
	control := func(r rune) bool { return r < 32 || r == 127 || r == '/' || r == '\\' }
	return u, u.Size >= 1 && u.Size <= 524288000 && strings.TrimSpace(u.Name) != "" && len(u.Name) <= 255 && u.Name != "." && u.Name != ".." && strings.IndexFunc(u.Name, control) < 0 && len(u.MIME) <= 100 && uploadMIME.MatchString(u.MIME) && uploadSHA.MatchString(u.Digest) && (u.Scope == "public" || u.Scope == "post" || u.Scope == "chat") && len(u.Alt) <= 500 && len(u.Description) <= 1000
}

type uploadInitStore interface {
	multipartReadiness
	UploadActorAllowed(context.Context, int64) (bool, error)
	ReserveMedia(context.Context) (int64, error)
	InsertUpload(context.Context, uploadSession) (bool, error)
}

func (s OracleSessions) UploadActorAllowed(ctx context.Context, user int64) (bool, error) {
	var n int
	e := s.DB.QueryRowContext(ctx, `SELECT COUNT(*) FROM n_users WHERE user_id=:id AND is_active=1 AND status='active'`, sql.Named("id", user)).Scan(&n)
	return n == 1, e
}
func (s OracleSessions) ReserveMedia(ctx context.Context) (int64, error) {
	var id int64
	e := s.DB.QueryRowContext(ctx, "SELECT seq_media_id.NEXTVAL FROM dual").Scan(&id)
	return id, e
}
func (s OracleSessions) InsertUpload(ctx context.Context, u uploadSession) (bool, error) {
	tx, e := s.DB.BeginTx(ctx, nil)
	if e != nil {
		return true, e
	}
	_, e = tx.ExecContext(ctx, `INSERT INTO n_media_upload_sessions(upload_id,owner_id,media_id,access_scope,file_name,mime_type,expected_size,expected_sha256,alt_text,description,store_id,staging_key,provider_upload_id,state,expires_at) VALUES(:id,:owner,:media,:access_scope,:file_name,:mime,:file_size,:digest,:alt,:description,:store,:stage,:provider,'open',TO_TIMESTAMP(:expiry,'YYYY-MM-DD"T"HH24:MI:SS'))`,
		u.ID, u.Owner, u.MediaID, u.Scope, u.Name, u.MIME, u.Size, u.Digest, u.Alt, u.Description, u.Store, u.Stage, u.Provider, u.Expires.UTC().Format("2006-01-02T15:04:05"))
	if e != nil {
		return tx.Rollback() == nil, e
	}
	return false, tx.Commit()
}
func uploadError(w http.ResponseWriter, status int) {
	respond(w, status, status*100+1, map[int]string{400: "上传参数无效", 403: "操作受限", 404: "上传不存在", 409: "上传状态冲突", 503: "媒体存储暂不可用"}[status], nil)
}
func uploadActor(w http.ResponseWriter, r *http.Request, codec *auth.TokenManager, repo SessionRepository) (int64, uploadInitStore, bool) {
	owner, ok := interactionActor(w, r, codec, repo)
	if !ok {
		return 0, nil, false
	}
	s, ok := repo.(uploadInitStore)
	if !ok {
		uploadError(w, 503)
		return 0, nil, false
	}
	allowed, e := s.UploadActorAllowed(r.Context(), owner)
	if e != nil {
		uploadError(w, 503)
		return 0, nil, false
	}
	if !allowed {
		uploadError(w, 403)
		return 0, nil, false
	}
	return owner, s, true
}

type uploadPartURL struct {
	Number int    `json:"part_number"`
	URL    string `json:"url"`
}

func initMultipart(w http.ResponseWriter, r *http.Request, codec *auth.TokenManager, repo SessionRepository, c RefreshConfig) {
	owner, s, ok := uploadActor(w, r, codec, repo)
	if !ok {
		return
	}
	fields, ok := uploadBody(r)
	u, valid := uploadInitFields(fields)
	if !ok || !valid {
		uploadError(w, 400)
		return
	}
	cfg := c.LocalStorage
	ctx := r.Context()
	if s.CheckMultipartSchema(ctx, cfg.mediaCatalog, u.Scope != "public") != nil {
		uploadError(w, 503)
		return
	}
	if cfg.provider == "local" {
		path := "/api/v2/media"
		if u.Scope != "public" {
			path += "/private"
		}
		respond(w, 200, 200, "upload initialized", map[string]string{"mode": "local", "upload_path": path})
		return
	}
	if cfg.provider != "s3" || cfg.s3 == nil || !storeIDPattern.MatchString(cfg.storeID) {
		uploadError(w, 503)
		return
	}
	start := c.clock().UTC().Truncate(time.Second)
	u.Expires = start.Add(900 * time.Second)
	if cfg.s3.token != "" || cfg.credentialExpirySet {
		if cfg.credentialExpiry.IsZero() {
			uploadError(w, 503)
			return
		}
		if cfg.credentialExpiry.Before(u.Expires) {
			u.Expires = cfg.credentialExpiry.UTC().Truncate(time.Second)
		}
	}
	ttl := int64(u.Expires.Sub(start) / time.Second)
	if ttl < 1 {
		uploadError(w, 503)
		return
	}
	var e error
	u.Owner = owner
	u.Store = cfg.storeID
	u.ID, e = randomUUID()
	if e != nil {
		uploadError(w, 503)
		return
	}
	u.MediaID, e = s.ReserveMedia(ctx)
	if e != nil || u.MediaID <= 0 {
		uploadError(w, 503)
		return
	}
	u.Stage = "temp/" + u.stem() + "/source"
	u.Provider, e = cfg.s3.startUpload(ctx, u.Stage)
	if e != nil {
		uploadError(w, 503)
		return
	}
	safe, e := s.InsertUpload(ctx, u)
	if e != nil {
		if safe {
			cfg.s3.abortUpload(ctx, u.Stage, u.Provider)
		}
		uploadError(w, 503)
		return
	}
	parts := make([]uploadPartURL, partCount(u.Size))
	for i := range parts {
		parts[i] = uploadPartURL{i + 1, cfg.s3.signedPart(u.Stage, u.Provider, i+1, partBytes(u.Size, i+1), start, ttl)}
	}
	respond(w, 200, 200, "upload initialized", map[string]any{"mode": "s3", "upload_id": u.ID, "expires_at": u.Expires.Format(time.RFC3339), "part_size": partSize, "parts": parts})
}
