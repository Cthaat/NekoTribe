package server

import (
	"context"
	"database/sql"
	"errors"
	"fmt"
	"math/rand/v2"
	"strings"
	"sync/atomic"
	"time"
)

const pushMaxAttempts = 5

// The database enforces uniqueness on this triple. Attempt is also a
// monotonically increasing fencing token for recovered leases.
type PushDeliveryJob struct {
	NotificationID, UserID int64
	SubscriptionID         string
	Attempt                int
	ExpiresAt              time.Time
}

// PushDeliveryTarget is a fresh snapshot, never a queued payload. Version
// identifies the registration even if its subscription ID is reused.
type PushDeliveryTarget struct {
	UserID                                        int64
	SubscriptionID, Platform, Version             string
	Endpoint, P256dh, Auth, DeviceToken           string
	Kind                                          string
	Active, Blocked, ResourceAllowed, PushEnabled bool
	Preferences                                   PushDeliveryPreferences
}

type PushDeliveryPreferences = b31NotificationPrefs

func (t PushDeliveryTarget) allowed(j PushDeliveryJob, now time.Time) bool {
	return t.Active && !t.Blocked && t.ResourceAllowed && t.PushEnabled &&
		t.UserID == j.UserID && t.SubscriptionID == j.SubscriptionID &&
		t.Preferences.UserID == j.UserID && isCommunityAlert(t.Kind) &&
		allowsCommunityAlert(t.Kind, t.Preferences, now)
}

type PushDeliveryResult struct {
	Status, ErrorCode string
	RetryAfter        time.Duration
	Gone              *PushDeliveryTarget
}

// Claim commits a one-minute lease before returning. Recheck must fail
// closed for missing resources or subscriptions. Finish fences by attempt
// and commits the state and any conditional deletion together. Its bool
// reports whether the exact registration was removed.
type PushDeliveryStore interface {
	Claim(context.Context) (PushDeliveryJob, bool, error)
	Recheck(context.Context, PushDeliveryJob) (PushDeliveryTarget, error)
	Finish(context.Context, PushDeliveryJob, PushDeliveryResult) (bool, error)
	Backlog(context.Context) (int64, error)
}

type PushDeliveryWorker struct {
	Enabled  bool
	Store    PushDeliveryStore
	Channels PushChannels

	sent, retried, dropped, gone, dead, unconfigured atomic.Uint64
}

func pushBackoff(attempt int) time.Duration {
	ceiling := time.Second << (attempt - 1)
	return ceiling/2 + rand.N(ceiling/2)
}

func pushDecision(j PushDeliveryJob, t PushDeliveryTarget, outcome pushOutcome, now time.Time) PushDeliveryResult {
	r := PushDeliveryResult{Status: "dropped", ErrorCode: string(outcome)}
	switch outcome {
	case pushAccepted:
		r.Status, r.ErrorCode = "sent", ""
	case pushGone:
		r.Gone = &t
	case pushRejected:
		r.Status = "dead"
	case pushRetry:
		if !now.Before(j.ExpiresAt) {
			r.ErrorCode = "expired"
		} else if j.Attempt >= pushMaxAttempts {
			r.Status = "dead"
		} else if delay := pushBackoff(j.Attempt); now.Add(delay).Before(j.ExpiresAt) {
			r.Status, r.RetryAfter = "pending", delay
		} else {
			r.ErrorCode = "expired"
		}
	}
	return r
}

func (w *PushDeliveryWorker) deliver(ctx context.Context, j PushDeliveryJob) PushDeliveryResult {
	expired := PushDeliveryResult{Status: "dropped", ErrorCode: "expired"}
	if !time.Now().Before(j.ExpiresAt) {
		return expired
	}
	// A crash during the final send still consumes that attempt.
	if j.Attempt < 1 || j.Attempt > pushMaxAttempts {
		return PushDeliveryResult{Status: "dead", ErrorCode: "exhausted"}
	}
	ctx, cancel := context.WithDeadline(ctx, j.ExpiresAt)
	defer cancel()
	target, err := w.Store.Recheck(ctx, j)
	now := time.Now()
	if !now.Before(j.ExpiresAt) {
		return expired
	}
	if err != nil || ctx.Err() != nil {
		return pushDecision(j, target, pushRetry, now)
	}
	if !target.allowed(j, now) {
		return PushDeliveryResult{Status: "dropped", ErrorCode: "policy"}
	}
	outcome := w.Channels.send(ctx, target, j.ExpiresAt)
	return pushDecision(j, target, outcome, time.Now())
}

// RunOnce processes at most one row and never opens a connection when disabled.
func (w *PushDeliveryWorker) RunOnce(ctx context.Context) (bool, error) {
	if !w.Enabled {
		return false, nil
	}
	if w.Store == nil {
		return false, errors.New("missing push delivery store")
	}
	// Bound the entire operation well inside the lease, including slow reads.
	ctx, cancel := context.WithTimeout(ctx, 40*time.Second)
	defer cancel()
	j, ok, err := w.Store.Claim(ctx)
	if err != nil || !ok {
		return false, err
	}
	r := w.deliver(ctx, j)
	cleaned, err := w.Store.Finish(ctx, j, r)
	if err != nil {
		return true, err
	}
	switch r.Status {
	case "sent":
		w.sent.Add(1)
	case "pending":
		w.retried.Add(1)
	case "dropped":
		if r.ErrorCode == string(pushUnconfigured) {
			w.unconfigured.Add(1)
		} else {
			w.dropped.Add(1)
		}
	case "dead":
		w.dead.Add(1)
	}
	if cleaned {
		w.gone.Add(1)
	}
	return true, nil
}

// RenderMetrics appends to the server's Prometheus text exposition without
// exposing endpoints, identifiers, provider errors or unbounded labels.
func (w *PushDeliveryWorker) RenderMetrics(ctx context.Context) (string, error) {
	backlog := "0"
	var err error
	if w.Enabled {
		if w.Store == nil {
			return "", errors.New("missing push delivery store")
		}
		var n int64
		n, err = w.Store.Backlog(ctx)
		if err != nil {
			backlog = "NaN"
		} else {
			backlog = fmt.Sprint(n)
		}
	}
	var b strings.Builder
	for _, m := range []struct {
		name  string
		value uint64
	}{
		{"push_delivery_sent_total", w.sent.Load()},
		{"push_delivery_retried_total", w.retried.Load()},
		{"push_delivery_gone_cleaned_total", w.gone.Load()},
		{"push_delivery_dead_total", w.dead.Load()},
	} {
		fmt.Fprintf(&b, "# TYPE %s counter\n%s %d\n", m.name, m.name, m.value)
	}
	fmt.Fprintf(&b, "# TYPE push_delivery_dropped_total counter\npush_delivery_dropped_total{reason=\"unconfigured\"} %d\npush_delivery_dropped_total{reason=\"other\"} %d\n", w.unconfigured.Load(), w.dropped.Load())
	fmt.Fprintf(&b, "# TYPE push_delivery_outbox_backlog gauge\npush_delivery_outbox_backlog %s\n", backlog)
	return b.String(), err
}

// OraclePushDeliveryStore expects UTC TIMESTAMPs and a unique constraint on
// (notification_id,user_id,subscription_id). No lock spans a provider call.
type OraclePushDeliveryStore struct{ DB *sql.DB }

const pushDueSQL = `((status='pending' AND (next_attempt_at<=` + dbUTC + ` OR expires_at<=` + dbUTC + `))
 OR (status='claimed' AND lease_until<=` + dbUTC + `))`

const pushKeySQL = `notification_id=:nid AND user_id=:recipient AND subscription_id=:sub_id`
const pushOwnedSQL = pushKeySQL + ` AND status='claimed' AND attempt_count=:attempt AND lease_until>` + dbUTC

func (j PushDeliveryJob) binds() []interface{} {
	return []interface{}{sql.Named("nid", j.NotificationID), sql.Named("recipient", j.UserID),
		sql.Named("sub_id", j.SubscriptionID), sql.Named("attempt", j.Attempt)}
}

func (s OraclePushDeliveryStore) Claim(ctx context.Context) (PushDeliveryJob, bool, error) {
	var j PushDeliveryJob
	tx, err := s.DB.BeginTx(ctx, nil)
	if err != nil {
		return j, false, err
	}
	defer tx.Rollback()
	var expires, sampled time.Time
	start := time.Now()
	err = tx.QueryRowContext(ctx, `SELECT notification_id,user_id,subscription_id,attempt_count,expires_at,`+dbUTC+`
  FROM n_push_delivery_outbox WHERE `+pushDueSQL+` AND ROWNUM=1 FOR UPDATE SKIP LOCKED`).
		Scan(&j.NotificationID, &j.UserID, &j.SubscriptionID, &j.Attempt, &expires, &sampled)
	if errors.Is(err, sql.ErrNoRows) {
		return j, false, nil
	}
	if err != nil {
		return j, false, err
	}
	res, err := tx.ExecContext(ctx, `UPDATE n_push_delivery_outbox SET status='claimed',
  updated_at=`+dbUTC+`,
  attempt_count=attempt_count+1,lease_until=`+dbUTC+`+INTERVAL '60' SECOND
  WHERE `+pushKeySQL+` AND attempt_count=:attempt AND `+pushDueSQL, j.binds()...)
	if err != nil {
		return j, false, err
	}
	if n, err := res.RowsAffected(); err != nil || n != 1 {
		return j, false, errors.New("push claim conflict")
	}
	j.Attempt++
	j.ExpiresAt = start.Add(expires.Sub(sampled))
	if err = tx.Commit(); err != nil {
		return j, false, err
	}
	return j, true, nil
}

func (s OraclePushDeliveryStore) Backlog(ctx context.Context) (int64, error) {
	var n int64
	err := s.DB.QueryRowContext(ctx, `SELECT COUNT(*) FROM n_push_delivery_outbox WHERE status IN ('pending','claimed')`).Scan(&n)
	return n, err
}

// Match the resource types emitted by the notification writers. A public
// group still requires current membership for its previously queued events.
// Unknown types have no implicit access, including NULL resource IDs.
const pushResourceSQL = `CASE
 WHEN n.resource_type='post' AND n.type IN ('mention','like','retweet','comment','reply') AND EXISTS (
  SELECT 1 FROM n_posts p JOIN n_users a ON a.user_id=p.author_id AND a.is_active=1
  WHERE p.post_id=n.resource_id AND p.is_deleted=0 AND fn_can_view_post(n.user_id,p.post_id)=1
  AND NOT EXISTS (SELECT 1 FROM n_user_blocks b WHERE
   (b.user_id=n.user_id AND b.target_user_id=p.author_id) OR (b.target_user_id=n.user_id AND b.user_id=p.author_id))) THEN 1
 WHEN n.resource_type='comment' AND n.type IN ('mention','like','comment','reply') AND EXISTS (
  SELECT 1 FROM n_comments c JOIN n_posts p ON p.post_id=c.post_id
  JOIN n_users a ON a.user_id=p.author_id AND a.is_active=1
  JOIN n_users ca ON ca.user_id=c.user_id AND ca.is_active=1
  WHERE c.comment_id=n.resource_id AND c.is_deleted=0 AND p.is_deleted=0 AND fn_can_view_post(n.user_id,p.post_id)=1
  AND NOT EXISTS (SELECT 1 FROM n_user_blocks b WHERE
   (b.user_id=n.user_id AND b.target_user_id IN (p.author_id,c.user_id))
   OR (b.target_user_id=n.user_id AND b.user_id IN (p.author_id,c.user_id)))) THEN 1
 WHEN n.resource_type=n.type AND n.type IN ('group_post','group_comment') AND EXISTS (
  SELECT 1 FROM n_group_members gm JOIN n_groups g ON g.group_id=gm.group_id
  JOIN n_group_posts p ON p.group_id=g.group_id AND p.is_deleted=0
  JOIN n_users a ON a.user_id=p.author_id AND a.is_active=1
  LEFT JOIN n_group_comments c ON n.type='group_comment' AND c.post_id=p.post_id
   AND c.comment_id=n.resource_id AND c.author_id=n.actor_id AND c.is_deleted=0
  WHERE gm.user_id=n.user_id AND gm.status='active' AND g.is_active=1 AND g.is_deleted=0
  AND ((n.type='group_post' AND p.post_id=n.resource_id AND p.author_id=n.actor_id) OR c.comment_id IS NOT NULL)
  AND NOT EXISTS (SELECT 1 FROM n_user_blocks b WHERE
   (b.user_id=n.user_id AND b.target_user_id=p.author_id) OR (b.target_user_id=n.user_id AND b.user_id=p.author_id))) THEN 1
 WHEN n.resource_type='group_invite' AND n.type='group_invite' AND EXISTS (
  SELECT 1 FROM n_group_invites i JOIN n_groups g ON g.group_id=i.group_id
  WHERE i.invite_id=n.resource_id AND i.invitee_id=n.user_id AND i.inviter_id=n.actor_id
  AND g.is_active=1 AND g.is_deleted=0 AND i.status='pending'
  AND (i.max_uses IS NULL OR NVL(i.used_count,0)<i.max_uses)
  AND (i.expires_at IS NULL OR i.expires_at>CURRENT_TIMESTAMP)) THEN 1
 WHEN n.resource_type='direct_message' AND n.type='direct_message' AND EXISTS (
  SELECT 1 FROM n_direct_messages dm JOIN n_direct_conversations dc ON dc.conversation_id=dm.conversation_id
  LEFT JOIN n_direct_conversation_reads dr ON dr.conversation_id=dc.conversation_id AND dr.user_id=n.user_id
  WHERE dm.message_id=n.resource_id AND dm.sender_id=n.actor_id AND dm.is_deleted=0 AND dc.is_deleted=0
  AND dm.message_id>NVL(dr.last_read_message_id,0)
  AND ((dc.user_low_id=n.user_id AND dc.user_high_id=n.actor_id)
    OR (dc.user_high_id=n.user_id AND dc.user_low_id=n.actor_id))) THEN 1
 WHEN n.resource_type='user' AND n.type='follow' AND n.resource_id=n.actor_id AND EXISTS (
  SELECT 1 FROM n_user_follows f WHERE f.follower_id=n.actor_id AND f.following_id=n.user_id AND f.status='active') THEN 1
 ELSE 0 END`

const pushVersionSQL = `TO_CHAR(updated_at,'YYYYMMDDHH24MISSFF9')`

// Read preferences and permissions at the same Oracle statement snapshot.
// Defaults for an absent preferences row match defaultNotificationPrefsGo.
const pushRecheckSQL = `SELECT s.user_id,s.subscription_id,s.platform,s.endpoint,s.p256dh,s.auth_secret,s.device_token,
 TO_CHAR(s.updated_at,'YYYYMMDDHH24MISSFF9'),n.type,
 CASE WHEN u.is_active=1 AND u.status='active' THEN 1 ELSE 0 END,
 CASE WHEN EXISTS (SELECT 1 FROM n_user_blocks b WHERE
  (b.user_id=n.user_id AND b.target_user_id=n.actor_id) OR (b.target_user_id=n.user_id AND b.user_id=n.actor_id))
  THEN 1 ELSE 0 END,
 ` + pushResourceSQL + `,
 CASE WHEN NVL(us.push_notification_enabled,1)=1 AND NVL(np.is_enabled,1)=1 THEN 1 ELSE 0 END,
 NVL(pf.mentions,1),NVL(pf.replies,1),NVL(pf.likes,1),NVL(pf.follows,1),
 NVL(pf.direct_messages,1),NVL(pf.group_events,1),NVL(pf.push_enabled,1),NVL(pf.quiet_hours_enabled,0),
 NVL(pf.quiet_start,'22:00'),NVL(pf.quiet_end,'07:00'),NVL(pf.timezone,'UTC')
 FROM (SELECT notification_id,user_id,subscription_id FROM n_push_delivery_outbox
  WHERE ` + pushOwnedSQL + ` AND expires_at>` + dbUTC + `) o
 JOIN n_notifications n ON n.notification_id=o.notification_id AND n.user_id=o.user_id
 JOIN n_users u ON u.user_id=n.user_id
 JOIN n_users actor ON actor.user_id=n.actor_id AND actor.is_active=1 AND actor.status='active'
 JOIN n_push_subscriptions s ON s.user_id=o.user_id AND s.subscription_id=o.subscription_id
 LEFT JOIN n_user_settings us ON us.user_id=u.user_id
 LEFT JOIN n_user_notif_prefs pf ON pf.user_id=u.user_id
 LEFT JOIN n_notification_preferences np ON np.user_id=n.user_id AND np.notification_type=n.type
 WHERE n.deleted_at IS NULL AND n.is_read=0
 AND NOT EXISTS (SELECT 1 FROM n_push_subscriptions other WHERE other.subscription_id<>s.subscription_id
  AND ((s.platform='web_push' AND other.endpoint=s.endpoint)
    OR (other.platform=s.platform AND other.device_token=s.device_token)))`

func (s OraclePushDeliveryStore) Recheck(ctx context.Context, j PushDeliveryJob) (PushDeliveryTarget, error) {
	var t PushDeliveryTarget
	prefs := &t.Preferences
	prefs.UserID = j.UserID
	var endpoint, key, auth, token sql.NullString
	var active, blocked, resource, enabled int
	var mentions, replies, likes, follows, direct, groups, push, quiet int
	err := s.DB.QueryRowContext(ctx, pushRecheckSQL, j.binds()...).Scan(
		&t.UserID, &t.SubscriptionID, &t.Platform, &endpoint, &key, &auth, &token, &t.Version, &t.Kind,
		&active, &blocked, &resource, &enabled, &mentions, &replies, &likes, &follows, &direct, &groups,
		&push, &quiet, &prefs.QuietStart, &prefs.QuietEnd, &prefs.Timezone)
	if errors.Is(err, sql.ErrNoRows) {
		return PushDeliveryTarget{}, nil
	}
	if err != nil {
		return PushDeliveryTarget{}, err
	}
	prefs.Mentions, prefs.Replies, prefs.Likes, prefs.Follows = mentions == 1, replies == 1, likes == 1, follows == 1
	prefs.DirectMessages, prefs.GroupEvents = direct == 1, groups == 1
	prefs.PushEnabled, prefs.QuietHoursEnabled = push == 1, quiet != 0
	t.Active, t.Blocked, t.ResourceAllowed, t.PushEnabled = active == 1, blocked != 0, resource == 1, enabled == 1
	t.Endpoint, t.P256dh, t.Auth, t.DeviceToken = endpoint.String, key.String, auth.String, token.String
	return t, nil
}

func (s OraclePushDeliveryStore) Finish(ctx context.Context, j PushDeliveryJob, r PushDeliveryResult) (bool, error) {
	tx, err := s.DB.BeginTx(ctx, nil)
	if err != nil {
		return false, err
	}
	defer tx.Rollback()
	args := append(j.binds(), sql.Named("state", r.Status), sql.Named("code", r.ErrorCode),
		sql.Named("delay_ms", r.RetryAfter.Milliseconds()))
	res, err := tx.ExecContext(ctx, `UPDATE n_push_delivery_outbox SET status=:state,last_error_code=:code,
  updated_at=`+dbUTC+`,
  lease_until=NULL,next_attempt_at=`+dbUTC+`+NUMTODSINTERVAL(:delay_ms/1000,'SECOND')
  WHERE `+pushOwnedSQL, args...)
	if err != nil {
		return false, err
	}
	if n, err := res.RowsAffected(); err != nil || n != 1 {
		return false, errors.New("push lease lost")
	}
	cleaned := false
	if t := r.Gone; t != nil {
		// Do not revoke a replacement registration after a delayed 404/410.
		res, err = tx.ExecContext(ctx, `DELETE FROM n_push_subscriptions WHERE user_id=:recipient AND subscription_id=:sub_id
   AND platform=:platform AND `+pushVersionSQL+`=:version_id
   AND ((platform='web_push' AND endpoint=:ep AND p256dh=:pkey AND auth_secret=:auth)
     OR (platform IN ('apns','fcm') AND device_token=:token))`,
			sql.Named("recipient", j.UserID), sql.Named("sub_id", j.SubscriptionID), sql.Named("platform", t.Platform),
			sql.Named("version_id", t.Version), sql.Named("ep", t.Endpoint), sql.Named("pkey", t.P256dh),
			sql.Named("auth", t.Auth), sql.Named("token", t.DeviceToken))
		if err != nil {
			return false, err
		}
		n, err := res.RowsAffected()
		if err != nil || n > 1 {
			return false, errors.New("push subscription cleanup conflict")
		}
		cleaned = n == 1
	}
	if err := tx.Commit(); err != nil {
		return false, err
	}
	return cleaned, nil
}
