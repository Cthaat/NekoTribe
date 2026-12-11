package server

import "context"

// A crash or a lost delete response can leave staging behind after a known
// commit. A committed receipt and its matching ready asset prove publication;
// no query here authorizes removing a final object or an in-flight upload.
func (s OracleSessions) reconcileCompleteStages(ctx context.Context, cfg LocalStorageConfig, after *string) {
	const query = `SELECT s.upload_id,s.media_id,s.owner_id,s.access_scope,s.store_id,s.staging_key,a.storage_key
FROM n_media_upload_sessions s JOIN n_media_assets a ON a.media_id=s.media_id AND a.owner_user_id=s.owner_id
WHERE s.state='complete' AND a.status='ready' AND s.store_id=:store
AND s.upload_id>NVL(:after_id,'!') ORDER BY s.upload_id FETCH FIRST 8 ROWS ONLY`
	rows, err := s.DB.QueryContext(ctx, query, cfg.storeID, *after)
	if err != nil {
		return
	}
	type candidate struct {
		uploadSession
		original string
	}
	var jobs []candidate
	for rows.Next() {
		var j candidate
		if rows.Scan(&j.ID, &j.MediaID, &j.Owner, &j.Scope, &j.Store, &j.Stage, &j.original) != nil {
			rows.Close()
			return
		}
		jobs = append(jobs, j)
	}
	err = rows.Err()
	if rows.Close() != nil || err != nil {
		return
	}
	if len(jobs) == 0 {
		*after = ""
	}
	for _, j := range jobs {
		if ctx.Err() != nil {
			return
		}
		*after = j.ID
		if j.validStore(cfg) && j.original == j.finalKey() {
			removeCompleteStage(ctx, cfg, j.uploadSession)
		}
	}
}

func removeCompleteStage(ctx context.Context, cfg LocalStorageConfig, u uploadSession) {
	head, err := cfg.s3.objectRequest(ctx, "HEAD", u.Stage, nil, nil, nil, 0, "")
	if err != nil {
		return
	}
	head.Body.Close()
	etag := head.Header.Get("ETag")
	if head.StatusCode != 200 || etag == "" {
		return
	}
	res, err := cfg.s3.objectRequest(ctx, "DELETE", u.Stage, nil, map[string]string{"if-match": etag}, nil, 0, "")
	if err == nil {
		res.Body.Close()
	}
}
