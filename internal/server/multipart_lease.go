package server

import (
	"context"
	"time"
)

func (s OracleSessions) renewUpload(ctx context.Context, u uploadSession) error {
	res, e := s.DB.ExecContext(ctx, `UPDATE n_media_upload_sessions SET lease_until=`+dbUTC+`+NUMTODSINTERVAL(300,'SECOND') WHERE upload_id=:id AND owner_id=:owner AND state='verifying' AND receipt_sha256=:fp AND lease_epoch=:epoch AND lease_until>`+dbUTC, u.ID, u.Owner, u.Fingerprint, u.Epoch)
	if e != nil {
		return e
	}
	n, e := res.RowsAffected()
	if e != nil {
		return e
	}
	if n != 1 {
		return claimError(409)
	}
	return nil
}

// Bound each renewal and stop provider work on loss of the epoch. Publication
// still performs a separate fenced Oracle transaction after the last renewal.
func maintainUpload(ctx context.Context, s multipartCompleteStore, u uploadSession) (context.Context, func() error) {
	work, cancel := context.WithCancelCause(ctx)
	done := make(chan struct{})
	stopped := make(chan struct{})
	go func() {
		defer close(stopped)
		timer := time.NewTicker(time.Minute)
		defer timer.Stop()
		for {
			select {
			case <-done:
				return
			case <-work.Done():
				return
			case <-timer.C:
				check, stop := context.WithTimeout(work, 10*time.Second)
				e := s.renewUpload(check, u)
				stop()
				if e != nil {
					cancel(e)
					return
				}
			}
		}
	}()
	stop := func() error {
		select {
		case <-done:
		default:
			close(done)
		}
		<-stopped
		e := context.Cause(work)
		cancel(context.Canceled)
		return e
	}
	return work, stop
}
