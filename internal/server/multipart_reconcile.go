package server

import (
	"context"
	"database/sql"
	"errors"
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
	var cursor multipartCursor
	tick := time.NewTicker(time.Minute)
	defer tick.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-tick.C:
			_ = s.sweepMultipart(ctx, c, &cursor)
		}
	}
}

type multipartCursor struct{ expired, deleted, verifying, staged string }

func (s OracleSessions) sweepMultipart(ctx context.Context, c RefreshConfig, cursor *multipartCursor) error {
	cfg := c.LocalStorage
	probe, cancel := context.WithTimeout(ctx, 10*time.Second)
	err := s.CheckMultipartSchema(probe, cfg.mediaCatalog, false)
	cancel()
	if err != nil {
		return err
	}
	// A slow provider in one queue must not exhaust another queue's budget.
	sweep, cancel := context.WithTimeout(ctx, 15*time.Second)
	expireErr := s.expireMultipart(sweep, cfg, &cursor.expired)
	cancel()
	sweep, cancel = context.WithTimeout(ctx, 15*time.Second)
	s.reconcileDeleted(sweep, cfg, &cursor.deleted)
	cancel()
	sweep, cancel = context.WithTimeout(ctx, 10*time.Second)
	s.reconcileCompleteStages(sweep, cfg, &cursor.staged)
	cancel()
	recovery, end := context.WithTimeout(ctx, 20*time.Minute)
	defer end()
	if err := s.CheckMultipartSchema(recovery, cfg.mediaCatalog, false); err != nil {
		return err
	}
	s.resumeMultipart(recovery, c, &cursor.verifying)
	return expireErr
}

// UUIDs sort after '!'. Advance past attempted rows even if they must be
// retained, and wrap only at the end of a pass.
const nextUploadPage = " AND upload_id>NVL(:after_id,'!') ORDER BY upload_id FETCH FIRST "

func (s OracleSessions) expireMultipart(ctx context.Context, cfg LocalStorageConfig, after *string) error {
	rows, e := s.DB.QueryContext(ctx, `SELECT upload_id FROM n_media_upload_sessions WHERE store_id=:store AND ((state='open' AND expires_at<=`+dbUTC+`) OR state IN ('expired','rejected'))`+nextUploadPage+"24 ROWS ONLY", cfg.storeID, *after)
	if e != nil {
		return e
	}
	var ids []string
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			rows.Close()
			return err
		}
		ids = append(ids, id)
	}
	e = rows.Err()
	if err := errors.Join(e, rows.Close()); err != nil {
		return err
	}
	if len(ids) == 0 {
		*after = ""
	}
	for _, id := range ids {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		*after = id
		if err := s.expireOneUpload(ctx, cfg, id); err != nil {
			e = err
		}
	}
	return e
}

func uploadQuery(id string, multipart bool) url.Values {
	if multipart {
		return url.Values{"uploadId": {id}}
	}
	return nil
}
func (s OracleSessions) expireOneUpload(ctx context.Context, cfg LocalStorageConfig, id string) error {
	tx, e := s.DB.BeginTx(ctx, nil)
	if e != nil {
		return e
	}
	defer tx.Rollback()
	var u uploadSession
	e = tx.QueryRowContext(ctx, `SELECT upload_id,owner_id,media_id,store_id,staging_key,provider_upload_id,state FROM n_media_upload_sessions WHERE upload_id=:id AND ((state='open' AND expires_at<=`+dbUTC+`) OR state IN ('rejected','expired')) FOR UPDATE SKIP LOCKED`, id).Scan(&u.ID, &u.Owner, &u.MediaID, &u.Store, &u.Stage, &u.Provider, &u.State)
	if errors.Is(e, sql.ErrNoRows) {
		return nil
	}
	if e != nil || !u.validStore(cfg) {
		return errSessionStore
	}
	// Lock excludes any claim on an eligible open row throughout cleanup. No
	// terminal cleanup deletes final keys; ambiguous publication is reconciled by replay.
	for _, query := range []bool{true, false} {
		res, e := cfg.s3.objectRequest(ctx, http.MethodDelete, u.Stage, uploadQuery(u.Provider, query), nil, nil, 0, "")
		if e != nil {
			return e
		}
		res.Body.Close()
		if res.StatusCode != 204 && res.StatusCode != 404 {
			return errSessionStore
		}
	}
	if err := writeOneChatRow(ctx, tx, `DELETE FROM n_media_upload_sessions WHERE upload_id=:id AND state=:state`, id, u.State); err != nil {
		return err
	}
	if err := tx.Commit(); err != nil {
		return err
	}
	if u.State != "rejected" {
		maintenanceStats.cleaned.Add(1)
	}
	return nil
}
