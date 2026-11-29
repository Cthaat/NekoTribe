package server

import (
	"context"

	"net/http"
	"net/url"
	"time"
)

// An init with an uncertain Oracle outcome can leave an unrecorded multipart
// upload. The bucket lifecycle must abort incomplete temp/b13/v1/ uploads.
// Persisted sessions can be expired without stealing an in-flight verification.
func (s OracleSessions) RunMultipartSweep(ctx context.Context, c RefreshConfig) {
	cfg := c.LocalStorage
	if !cfg.mediaDraft || cfg.s3 == nil || !storeIDPattern.MatchString(cfg.storeID) {
		return
	}
	tick := time.NewTicker(time.Minute)
	defer tick.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-tick.C:
			sweep, cancel := context.WithTimeout(ctx, 40*time.Second)
			if s.CheckMultipartSchema(sweep, cfg.mediaCatalog, false) == nil {
				s.expireMultipart(sweep, cfg)
				s.reconcileDeleted(sweep, cfg)
			}
			cancel()
			recovery, end := context.WithTimeout(ctx, 20*time.Minute)
			if s.CheckMultipartSchema(recovery, cfg.mediaCatalog, false) == nil {
				s.resumeMultipart(recovery, c)
			}
			end()
		}
	}
}

func (s OracleSessions) expireMultipart(ctx context.Context, cfg LocalStorageConfig) {
	rows, e := s.DB.QueryContext(ctx, `SELECT upload_id FROM n_media_upload_sessions WHERE store_id=:store AND ((state='open' AND expires_at<=`+dbUTC+`) OR state IN ('expired','rejected')) ORDER BY expires_at FETCH FIRST 24 ROWS ONLY`, cfg.storeID)
	if e != nil {
		return
	}
	var ids []string
	for rows.Next() {
		var id string
		if rows.Scan(&id) != nil {
			rows.Close()
			return
		}
		ids = append(ids, id)
	}
	e = rows.Err()
	if rows.Close() != nil || e != nil {
		return
	}
	for _, id := range ids {
		if ctx.Err() != nil {
			return
		}
		s.expireOneUpload(ctx, cfg, id)
	}
}

func uploadQuery(id string, multipart bool) url.Values {
	if multipart {
		return url.Values{"uploadId": {id}}
	}
	return nil
}
func (s OracleSessions) expireOneUpload(ctx context.Context, cfg LocalStorageConfig, id string) {
	tx, e := s.DB.BeginTx(ctx, nil)
	if e != nil {
		return
	}
	defer tx.Rollback()
	var u uploadSession
	e = tx.QueryRowContext(ctx, `SELECT upload_id,owner_id,media_id,store_id,staging_key,provider_upload_id,state FROM n_media_upload_sessions WHERE upload_id=:id AND ((state='open' AND expires_at<=`+dbUTC+`) OR state IN ('rejected','expired')) FOR UPDATE SKIP LOCKED`, id).Scan(&u.ID, &u.Owner, &u.MediaID, &u.Store, &u.Stage, &u.Provider, &u.State)
	if e != nil || !u.validStore(cfg) {
		return
	}
	// Lock excludes any claim on an eligible open row throughout cleanup. No
	// terminal cleanup deletes final keys; ambiguous publication is reconciled by replay.
	for _, query := range []bool{true, false} {
		res, e := cfg.s3.objectRequest(ctx, http.MethodDelete, u.Stage, uploadQuery(u.Provider, query), nil, nil, 0, "")
		if e != nil {
			return
		}
		res.Body.Close()
		if res.StatusCode != 204 && res.StatusCode != 404 {
			return
		}
	}
	_, e = tx.ExecContext(ctx, `DELETE FROM n_media_upload_sessions WHERE upload_id=:id AND state=:state`, id, u.State)
	if e == nil {
		_ = tx.Commit()
	}
}
