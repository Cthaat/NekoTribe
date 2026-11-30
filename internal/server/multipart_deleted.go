package server

import (
	"context"
	"net/http"
)

// A retained completion receipt is the ownership record when physical cleanup
// failed after a confirmed delete. Never infer a deletion target from a URL.
func (s OracleSessions) reconcileDeleted(ctx context.Context, c LocalStorageConfig, after *string) {
	const missing = ` AND NOT EXISTS (SELECT 1 FROM n_media_assets a WHERE a.media_id=s.media_id)`
	const due = ` FROM n_media_upload_sessions s WHERE s.state='complete' AND s.expires_at+INTERVAL '1' DAY<=` + dbUTC + missing
	rows, e := s.DB.QueryContext(ctx, "SELECT s.upload_id"+due+" AND s.store_id=:store"+nextUploadPage+"8 ROWS ONLY", c.storeID, *after)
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
	if len(ids) == 0 {
		*after = ""
	}
	for _, id := range ids {
		if ctx.Err() != nil {
			return
		}
		*after = id
		func() {
			tx, e := s.DB.BeginTx(ctx, nil)
			if e != nil {
				return
			}
			defer tx.Rollback()
			var u uploadSession
			e = tx.QueryRowContext(ctx, "SELECT s.upload_id,s.media_id,s.owner_id,s.expected_sha256,s.access_scope,s.store_id,s.staging_key"+due+" AND s.upload_id=:id FOR UPDATE SKIP LOCKED", id).Scan(&u.ID, &u.MediaID, &u.Owner, &u.Digest, &u.Scope, &u.Store, &u.Stage)
			if e != nil || !u.validStore(c) {
				return
			}
			keys := map[string]string{"original": u.finalKey()}
			if u.Scope == "public" {
				keys["thumb"] = "posts/" + u.stem() + "/thumb.jpg"
				keys["medium"] = "posts/" + u.stem() + "/medium.jpg"
			}
			for role, k := range keys {
				if !removeRetained(ctx, c.s3, u, role, k) {
					return
				}
			}
			res, e := c.s3.objectRequest(ctx, "DELETE", u.Stage, nil, nil, nil, 0, "")
			if e != nil {
				return
			}
			res.Body.Close()
			if res.StatusCode != 204 && res.StatusCode != 404 {
				return
			}
			_, e = tx.ExecContext(ctx, "DELETE FROM n_media_upload_sessions WHERE upload_id=:id AND state='complete'", id)
			if e == nil {
				_ = tx.Commit()
			}
		}()
	}
}
func removeRetained(ctx context.Context, s *s3Storage, u uploadSession, role, key string) bool {
	res, e := s.objectRequest(ctx, "HEAD", key, nil, nil, nil, 0, "")
	if e != nil {
		return false
	}
	res.Body.Close()
	if res.StatusCode == 404 {
		return true
	}
	digest := res.Header.Get("x-amz-meta-b13-object-sha256")
	if res.StatusCode != 200 || !uploadSHA.MatchString(digest) || role == "original" && digest != u.Digest || !matchesObject(res, u, role, digest) {
		return false
	}
	etag := res.Header.Get("ETag")
	if etag == "" {
		return false
	}
	res, e = s.objectRequest(ctx, http.MethodDelete, key, nil, map[string]string{"if-match": etag}, nil, 0, "")
	if e != nil {
		return false
	}
	res.Body.Close()
	return res.StatusCode == 204 || res.StatusCode == 404
}
