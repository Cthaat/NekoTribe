package server

import (
	"context"
	"database/sql"
	"errors"
	"os"
	"strings"
	"time"
)

const dueMediaDelete = "((state='pending' AND next_attempt_at<=" + dbUTC + ") OR (state='claimed' AND lease_until<=" + dbUTC + "))"

func (s OracleSessions) RunMediaDeleteSweep(ctx context.Context, cfg RefreshConfig) {
	c := cfg.LocalStorage
	kind, store := c.cleanupBinding()
	if !c.mediaDraft || kind == "" {
		return
	}
	tick := time.NewTicker(time.Minute)
	defer tick.Stop()
	for {
		select {
		case <-ctx.Done():
			return
		case <-tick.C:
			run, stop := context.WithTimeout(ctx, 8*time.Minute)
			s.sweepMediaDeletes(run, cfg, kind, store)
			stop()
		}
	}
}

type deleteJob struct {
	media int64
	role  string
}

func (s OracleSessions) sweepMediaDeletes(ctx context.Context, cfg RefreshConfig, kind, store string) error {
	conn, err := s.DB.Conn(ctx)
	if err != nil {
		return err
	}
	if err := checkDeleteOutbox(ctx, conn, cfg.LocalStorage.mediaCatalog); err != nil {
		conn.Close()
		return err
	}
	rows, err := conn.QueryContext(ctx, "SELECT media_id,object_role FROM n_media_delete_outbox WHERE store_kind=:kind AND store_id=:store_id AND "+dueMediaDelete+" ORDER BY next_attempt_at,media_id,object_role FETCH FIRST 16 ROWS ONLY", kind, store)
	if err != nil {
		conn.Close()
		return err
	}
	var jobs []deleteJob
	for rows.Next() {
		var job deleteJob
		if err := rows.Scan(&job.media, &job.role); err != nil {
			rows.Close()
			conn.Close()
			return err
		}
		jobs = append(jobs, job)
	}
	err = rows.Err()
	closeErr := rows.Close()
	conn.Close()
	if err := errors.Join(err, closeErr); err != nil {
		return err
	}
	var failed error
	for _, job := range jobs {
		if ctx.Err() != nil {
			return ctx.Err()
		}
		attempt, cancel := context.WithTimeout(ctx, 2*time.Minute)
		intent, err := s.claimDelete(attempt, job, kind, store)
		if err == nil {
			err = s.replayDelete(attempt, cfg, intent)
		}
		cancel()
		if err != nil && !errors.Is(err, sql.ErrNoRows) {
			failed = err
		}
	}
	return failed
}

func (s OracleSessions) claimDelete(ctx context.Context, job deleteJob, kind, store string) (MediaDeleteIntent, error) {
	var intent MediaDeleteIntent
	tx, err := s.DB.BeginTx(ctx, nil)
	if err != nil {
		return intent, err
	}
	defer tx.Rollback()
	const claim = "UPDATE n_media_delete_outbox SET state='claimed',lease_epoch=lease_epoch+1,lease_until=" + dbUTC + "+INTERVAL '3' MINUTE WHERE media_id=:media AND object_role=:role AND store_kind=:kind AND store_id=:store_id AND " + dueMediaDelete
	n, err := postTxExecute(ctx, tx, claim, job.media, job.role, kind, store)
	if err == nil && n == 0 {
		return intent, sql.ErrNoRows
	}
	if err != nil || n != 1 {
		return intent, errSessionStore
	}
	const read = "SELECT media_id,owner_id,object_role,store_kind,store_id,object_key,identity_kind,identity_value,lease_epoch FROM n_media_delete_outbox WHERE media_id=:media AND object_role=:role"
	err = tx.QueryRowContext(ctx, read, job.media, job.role).Scan(&intent.MediaID, &intent.OwnerID, &intent.Role, &intent.StoreKind, &intent.StoreID, &intent.Key, &intent.Kind, &intent.Value, &intent.Epoch)
	if err != nil {
		return intent, err
	}
	return intent, tx.Commit()
}

func (s OracleSessions) replayDelete(ctx context.Context, cfg RefreshConfig, intent MediaDeleteIntent) error {
	tx, err := s.DB.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	const live = "media_id=:media AND object_role=:role AND lease_epoch=:epoch AND state='claimed' AND lease_until>" + dbUTC
	args := []any{sql.Named("media", intent.MediaID), sql.Named("role", intent.Role), sql.Named("epoch", intent.Epoch)}
	var one int
	if err := tx.QueryRowContext(ctx, "SELECT 1 FROM n_media_delete_outbox WHERE "+live+" FOR UPDATE", args...).Scan(&one); err != nil {
		return err
	}
	state := "held"
	c := cfg.LocalStorage
	kind, store := c.cleanupBinding()
	if kind == intent.StoreKind && store == intent.StoreID && validDeleteIntent(intent) && c.DeleteAdapter != nil {
		var observed MediaDeleteDecision
		act := func(volume *os.Root) (MediaDeleteDecision, error) {
			ok, err := deleteUnreferenced(ctx, tx, intent)
			if err != nil {
				return DeleteTransient, err
			}
			if !ok {
				return DeleteShared, nil
			}
			if err := tx.QueryRowContext(ctx, "SELECT 1 FROM n_media_delete_outbox WHERE "+live, args...).Scan(&one); err != nil {
				return DeleteTransient, err
			}
			observed, err = removeIntentObject(ctx, c, volume, intent)
			return observed, err
		}
		decision, err := c.DeleteAdapter.WithClaim(ctx, tx, intent, act)
		switch {
		case decision == DeleteTransient:
			state = "pending"
		case err == nil && observed == decision && (decision == DeleteRemoved || decision == DeleteAbsent):
			state = "done"
		}
	}
	const ack = "UPDATE n_media_delete_outbox SET state=:next_state,lease_until=NULL,next_attempt_at=" + dbUTC + "+INTERVAL '30' SECOND WHERE " + live
	if err := writeOneChatRow(ctx, tx, ack, append([]any{sql.Named("next_state", state)}, args...)...); err != nil {
		return err
	}
	return tx.Commit()
}

func validDeleteIntent(i MediaDeleteIntent) bool {
	key, err := normalizeLocalFileKey(i.Key)
	if err != nil || key != i.Key || reservedMediaKey(key) || i.Epoch <= 0 || i.OwnerID <= 0 || i.MediaID <= 0 || !validCleanupIdentity(i.StoreKind, i.MediaDeleteIdentity) {
		return false
	}
	switch i.Role {
	case "original":
		return strings.HasPrefix(key, "posts/") || strings.HasPrefix(key, "avatars/") || isPrivateStorageKey(key)
	case "thumb", "medium":
		return strings.HasPrefix(key, "posts/") || strings.HasPrefix(key, "avatars/")
	}
	return false
}

func deleteUnreferenced(ctx context.Context, tx *sql.Tx, i MediaDeleteIntent) (bool, error) {
	if err := checkDeleteObjectReferences(ctx, tx, i.MediaID, i.Key, 0); err != nil {
		if errors.Is(err, errMediaInUse) {
			return false, nil
		}
		return false, err
	}
	linked, err := directAssetLinked(ctx, tx, sql.Named("media_id", i.MediaID))
	return !linked, err
}
