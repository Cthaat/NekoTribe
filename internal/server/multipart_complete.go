package server

import (
	"context"
	"database/sql"
	"errors"
	"net/http"
	"strings"
	"time"

	"github.com/Cthaat/NekoTribe/backend-go/internal/auth"
)

type mediaQueryRow interface {
	QueryRowContext(context.Context, string, ...any) *sql.Row
}

func readyUpload(ctx context.Context, q mediaQueryRow, u uploadSession, policy StorageURLPolicy) (PostMedia, error) {
	const query = `SELECT ma.media_id,ma.media_type,ma.file_name,ma.public_url,ma.file_size,ma.mime_type,ma.width,ma.height,ma.duration,ma.thumbnail_url,ma.alt_text,ma.description,ma.status,ma.created_at FROM n_media_assets ma WHERE ma.media_id=:id AND ma.owner_user_id=:owner AND ma.status='ready' AND ma.storage_key=:key`
	media, e := scanPreviewMedia(ctx, q.QueryRowContext(ctx, previewSelect(ctx, query), u.MediaID, u.Owner, u.finalKey()))
	if errors.Is(e, sql.ErrNoRows) {
		return media, claimError(404)
	}
	if e != nil {
		return media, e
	}
	e = normalizePostMedia(policy, &media)
	return media, e
}
func (s OracleSessions) commitUpload(ctx context.Context, u uploadSession, in mediaUploadInput, policy StorageURLPolicy) (PostMedia, error) {
	var out PostMedia
	tx, e := s.DB.BeginTx(ctx, nil)
	if e != nil {
		return out, e
	}
	defer tx.Rollback()
	res, e := tx.ExecContext(ctx, `UPDATE n_media_upload_sessions SET state='complete',lease_until=NULL WHERE upload_id=:id AND owner_id=:owner AND state='verifying' AND lease_epoch=:epoch AND receipt_sha256=:fp AND lease_until>`+dbUTC, u.ID, u.Owner, u.Epoch, u.Fingerprint)
	if e != nil {
		return out, e
	}
	n, e := res.RowsAffected()
	if e != nil {
		return out, e
	}
	if n != 1 {
		return out, claimError(409)
	}
	cols := "media_id,owner_user_id,storage_key,public_url,file_name,file_size,media_type,mime_type,width,height,alt_text,description,thumbnail_url,blurhash,medium_storage_key,status"
	vals := ":media_id,:owner_id,:object_key,:public_url,:file_name,:file_size,:media_type,:mime_type,:media_width,:media_height,:alt_text,:description,:thumb_url,:blurhash,:medium_key,'ready'"
	args := []any{u.MediaID, u.Owner, in.Key, in.PublicURL, u.Name, u.Size, in.MediaType, in.MIMEType, in.Width, in.Height, u.Alt, u.Description, in.ThumbnailURL, in.BlurHash, in.MediumKey}
	if u.Scope != "public" {
		cols += ",access_scope"
		vals += ",:scope"
		args = append(args, u.Scope)
	}
	if _, e = tx.ExecContext(ctx, "INSERT INTO n_media_assets ("+cols+") VALUES ("+vals+")", args...); e != nil {
		return out, e
	}
	out, e = readyUpload(ctx, tx, u, policy)
	if e != nil {
		return out, e
	}
	return out, tx.Commit()
}

type multipartCompleteStore interface {
	renewUpload(context.Context, uploadSession) error
	takeUpload(context.Context, string, int64, []partReceipt, LocalStorageConfig) (uploadSession, error)
	updateUpload(context.Context, uploadSession, string) error
	commitUpload(context.Context, uploadSession, mediaUploadInput, StorageURLPolicy) (PostMedia, error)
	replayUpload(context.Context, uploadSession, StorageURLPolicy) (PostMedia, error)
}

func (s OracleSessions) replayUpload(ctx context.Context, u uploadSession, p StorageURLPolicy) (PostMedia, error) {
	return readyUpload(ctx, s.DB, u, p)
}

func completeMultipart(w http.ResponseWriter, r *http.Request, codec *auth.TokenManager, repo SessionRepository, c RefreshConfig, id string) {
	owner, initStore, ok := uploadActor(w, r, codec, repo)
	if !ok {
		return
	}
	fields, ok := uploadBody(r)
	parts, valid := receipts(fields)
	if !ok || !valid || !uploadUUID.MatchString(id) {
		uploadError(w, 400)
		return
	}
	cfg := c.LocalStorage
	ctx := r.Context()
	store, ok := repo.(multipartCompleteStore)
	if !ok || initStore.CheckMultipartSchema(ctx, cfg.mediaCatalog, false) != nil {
		uploadError(w, 503)
		return
	}
	ctx, cancel := context.WithTimeout(ctx, mediaUploadBodyTimeout)
	defer cancel()
	_ = http.NewResponseController(w).SetWriteDeadline(time.Now().Add(mediaUploadBodyTimeout + time.Minute))
	u, e := store.takeUpload(ctx, id, owner, parts, cfg)
	if e != nil {
		uploadError(w, claimStatus(e))
		return
	}
	if u.State == "complete" {
		media, e := store.replayUpload(ctx, u, c.Storage)
		if e != nil {
			uploadError(w, claimStatus(e))
			return
		}
		respond(w, 200, 200, "media uploaded", media)
		return
	}
	media, e := finishClaim(ctx, store, c, u, parts)
	if e != nil {
		uploadError(w, claimStatus(e))
		return
	}
	respond(w, 200, 200, "media uploaded", media)
}
func finishClaim(ctx context.Context, store multipartCompleteStore, c RefreshConfig, u uploadSession, parts []partReceipt) (PostMedia, error) {
	var empty PostMedia
	cfg := c.LocalStorage
	work, stop := maintainUpload(ctx, store, u)
	defer stop()
	src, e := cfg.s3.verifiedSource(work, u, parts)
	if e != nil {
		if lost := stop(); lost != nil {
			return empty, lost
		}
		state := ""
		if claimStatus(e) == 400 {
			state = "rejected"
		} else if claimStatus(e) == 409 && u.State == "open" {
			state = "open"
		}
		if state != "" {
			if err := store.updateUpload(ctx, u, state); err != nil {
				return empty, err
			}
		}
		return empty, e
	}
	defer src.close()
	in, e := cfg.s3.publishVerified(work, u, src)
	if lost := stop(); lost != nil {
		return empty, lost
	}
	if e != nil {
		return empty, e
	}
	if u.Scope == "public" {
		in.PublicURL, e = normalizeAvatarURL(c.Storage, in.PublicURL)
		if e != nil {
			return empty, e
		}
		if in.ThumbnailURL != nil {
			canonical, e := normalizeAvatarURL(c.Storage, *in.ThumbnailURL)
			if e != nil {
				return empty, e
			}
			in.ThumbnailURL = &canonical
		}
	}
	media, e := store.commitUpload(ctx, u, in, c.Storage)
	if e != nil {
		return empty, e
	}
	// A lost commit acknowledgement leaves staging and finals intact. The
	// current owner can replay the durable receipt across backends.
	if res, e := cfg.s3.objectRequest(ctx, "DELETE", u.Stage, nil, nil, nil, 0, ""); e == nil {
		res.Body.Close()
	}
	return media, nil
}
func completeUploadID(path string) (string, bool) {
	rest, ok := strings.CutPrefix(path, "/api/v2/media/uploads/")
	if !ok {
		return "", false
	}
	id, ok := strings.CutSuffix(rest, "/complete")
	return id, ok && id != "" && !strings.Contains(id, "/")
}
