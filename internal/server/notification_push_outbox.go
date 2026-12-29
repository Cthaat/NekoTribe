package server

import (
	"context"
	"database/sql"
	"log"
	"os"
	"sync"
	"time"
)

// Only identifiers cross the post-commit boundary. A full queue, missing
// migration or unavailable database must never hold up the inbox response.
type committedPush struct {
	db                 *sql.DB
	user, notification int64
	kind               string
}

var (
	pushEnqueueOnce  sync.Once
	pushEnqueueQueue = make(chan committedPush, 512)
)

func (s OracleSessions) queueCommittedPush(user int64, kind string, notice *notificationStored) {
	if notice == nil || !notice.PushEnabled || !isCommunityAlert(kind) || !b31Enabled() || os.Getenv("NEKO_PUSH_ENQUEUE") != "1" {
		return
	}
	pushEnqueueOnce.Do(func() {
		for range 2 {
			go func() {
				for job := range pushEnqueueQueue {
					job.run()
				}
			}()
		}
	})
	select {
	case pushEnqueueQueue <- committedPush{s.DB, user, notice.ID, kind}:
	default:
		log.Print("push outbox queue full")
	}
}

func (job committedPush) run() {
	ctx, cancel := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancel()
	if err := job.enqueue(ctx); err != nil {
		log.Print("push outbox enqueue unavailable")
	}
}

// Re-read the notification and account at insertion. Target the triple's
// unique index, so replay skips only matching rows, never other SQL errors.
const insertPendingPushSQL = `INSERT /*+ IGNORE_ROW_ON_DUPKEY_INDEX(n_push_delivery_outbox (notification_id,user_id,subscription_id)) */
 INTO n_push_delivery_outbox
 (notification_id,user_id,subscription_id,status,attempt_count,next_attempt_at,lease_until,expires_at,last_error_code,created_at)
 SELECT n.notification_id,n.user_id,s.subscription_id,'pending',0,` + dbUTC + `,NULL,` + dbUTC + `+INTERVAL '1' DAY,NULL,` + dbUTC + `
 FROM n_notifications n
 JOIN n_users u ON u.user_id=n.user_id AND u.is_active=1 AND u.status='active'
 JOIN n_push_subscriptions s ON s.user_id=n.user_id AND s.subscription_id=:sub_id
 LEFT JOIN n_user_settings us ON us.user_id=n.user_id
 LEFT JOIN n_notification_preferences np ON np.user_id=n.user_id AND np.notification_type=n.type
 WHERE n.user_id=:recipient AND n.notification_id=:nid AND n.type=:kind
 AND n.is_read=0 AND n.deleted_at IS NULL
 AND NVL(us.push_notification_enabled,1)=1 AND NVL(np.is_enabled,1)=1`

const pushCandidatesSQL = `SELECT subscription_id,platform,endpoint,p256dh,auth_secret,device_token
 FROM n_push_subscriptions WHERE user_id=:recipient ORDER BY subscription_id FETCH FIRST 10 ROWS ONLY`

func pushCandidates(ctx context.Context, tx *sql.Tx, user int64) ([]string, error) {
	rows, err := tx.QueryContext(ctx, pushCandidatesSQL, sql.Named("recipient", user))
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var ids []string
	for rows.Next() {
		var id, platform string
		var endpoint, key, auth, token sql.NullString
		if err := rows.Scan(&id, &platform, &endpoint, &key, &auth, &token); err != nil {
			return nil, err
		}
		if platform == "web_push" {
			if _, err := checkPushHost(endpoint.String); err != nil {
				continue
			}
			if _, _, err := validatePushKeysGo(map[string]interface{}{"p256dh": key.String, "auth": auth.String}); err != nil {
				continue
			}
		} else if !validPushDeviceToken(platform, token.String) {
			continue
		}
		ids = append(ids, id)
	}
	return ids, rows.Err()
}

func (job committedPush) enqueue(ctx context.Context) error {
	tx, err := job.db.BeginTx(ctx, nil)
	if err != nil {
		return err
	}
	defer tx.Rollback()
	prefs, err := b31OracleReadNotifPrefs(ctx, tx, job.user)
	if err != nil {
		return err
	}
	if prefs.UserID != job.user || !isCommunityAlert(job.kind) || !allowsCommunityAlert(job.kind, prefs, time.Now()) {
		return nil
	}
	ids, err := pushCandidates(ctx, tx, job.user)
	if err != nil {
		return err
	}
	for _, id := range ids {
		if _, err := tx.ExecContext(ctx, insertPendingPushSQL, sql.Named("sub_id", id),
			sql.Named("recipient", job.user), sql.Named("nid", job.notification), sql.Named("kind", job.kind)); err != nil {
			return err
		}
	}
	return tx.Commit()
}
