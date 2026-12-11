package server

import "context"

// Only a verifying claim already admitted before expiry is eligible. Carry
// its recorded receipt forward; the sweeper never issues another signed URL.
func (s OracleSessions) resumeMultipart(ctx context.Context, c RefreshConfig, after *string) {
	cfg := c.LocalStorage
	rows, e := s.DB.QueryContext(ctx, `SELECT upload_id,owner_id,receipt_sha256 FROM n_media_upload_sessions WHERE state='verifying' AND lease_until<=`+dbUTC+" AND store_id=:store"+nextUploadPage+"2 ROWS ONLY", cfg.storeID, *after)
	if e != nil {
		return
	}
	type candidate struct {
		id, fp string
		owner  int64
	}
	var jobs []candidate
	for rows.Next() {
		var j candidate
		if rows.Scan(&j.id, &j.owner, &j.fp) != nil {
			rows.Close()
			return
		}
		jobs = append(jobs, j)
	}
	e = rows.Err()
	if rows.Close() != nil || e != nil {
		return
	}
	if len(jobs) == 0 {
		*after = ""
	}
	ctx = context.WithValue(ctx, mediaDraftContext{}, cfg)
	for _, j := range jobs {
		if ctx.Err() != nil {
			return
		}
		*after = j.id
		if allowed, e := s.UploadActorAllowed(ctx, j.owner); e != nil || !allowed {
			continue
		}
		u, e := s.claimByFingerprint(ctx, j.id, j.owner, j.fp, 0, cfg, true)
		if e != nil {
			continue
		}
		_, _ = finishClaim(ctx, s, c, u, nil)
	}
}
