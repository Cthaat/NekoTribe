package server

import (
	"context"
	"database/sql"
	"database/sql/driver"
	"errors"
	"strings"
	"testing"
	"time"
)

type pushOutboxFixture struct {
	testConnector
	mode            string
	rows            map[testPushKey]bool
	writes, reads   int
	finished        chan struct{}
	started, resume chan struct{}
}

func (f *pushOutboxFixture) Connect(context.Context) (driver.Conn, error) {
	return &pushOutboxConn{&testConn{f.state}, f}, nil
}

type pushOutboxConn struct {
	*testConn
	f *pushOutboxFixture
}

type pushOutboxTx struct {
	*testTx
	finished chan struct{}
}

func (tx *pushOutboxTx) Commit() error {
	err := tx.testTx.Commit()
	if tx.finished != nil && tx.state.commits == 2 {
		close(tx.finished)
	}
	return err
}

func (tx *pushOutboxTx) Rollback() error {
	err := tx.testTx.Rollback()
	if tx.finished != nil {
		close(tx.finished)
	}
	return err
}

func (c *pushOutboxConn) Begin() (driver.Tx, error) {
	return &pushOutboxTx{&testTx{c.state}, c.f.finished}, nil
}

func (c *pushOutboxConn) QueryContext(_ context.Context, q string, args []driver.NamedValue) (driver.Rows, error) {
	f := c.f
	switch q {
	case notificationDeliverySQL:
		return &alertRows{values: []driver.Value{1, 1}}, nil
	case "SELECT seq_notification_id.NEXTVAL FROM dual":
		return &pushWriteRows{int64(44)}, nil
	case b31ReadNotifPrefsSQL:
		f.reads++
		if f.mode == "read-failure" {
			return nil, errors.New("private preferences")
		}
		likes, push, quiet, zone := 1, 1, 0, "Asia/Shanghai"
		switch f.mode {
		case "likes-off":
			likes = 0
		case "push-off":
			push = 0
		case "quiet":
			quiet = 1
		case "bad-zone":
			quiet, zone = 1, "Local"
		}
		return &alertRows{values: []driver.Value{args[0].Value, 1, 1, likes, 1, 1, 1, push, quiet, "00:00", "00:00", zone, time.Now()}}, nil
	case pushCandidatesSQL:
		return &queueRows{width: 6, rows: [][]driver.Value{
			{"web", "web_push", "https://web.push.apple.com/opaque", testRegistrationKey, testRegistrationAuth, nil},
			{"phone", "fcm", nil, nil, nil, "device:one"},
			{"tablet", "apns", nil, nil, nil, strings.Repeat("12", 32)},
			{"bad-key", "web_push", "https://web.push.apple.com/opaque", "invalid", testRegistrationAuth, nil},
			{"private", "web_push", "https://127.0.0.1/device", testRegistrationKey, testRegistrationAuth, nil},
			{"foreign", "web_push", "https://unlisted.example/device", testRegistrationKey, testRegistrationAuth, nil},
			{"malformed", "apns", nil, nil, nil, "broken"},
			{"unknown", "other", nil, nil, nil, "abc"},
		}}, nil
	}
	return nil, errors.New("unexpected outbox query")
}

func (c *pushOutboxConn) ExecContext(_ context.Context, q string, args []driver.NamedValue) (driver.Result, error) {
	f := c.f
	if q == insertNotificationSQL {
		return driver.RowsAffected(1), nil
	}
	if q != insertPendingPushSQL || len(args) != 4 || args[3].Value != "like" {
		return nil, errors.New("unexpected statement")
	}
	f.writes++
	if f.started != nil && f.writes == 1 {
		close(f.started)
		<-f.resume
	}
	if f.mode == "write-failure" {
		return nil, errors.New("private provider details")
	}
	key := testPushKey{args[2].Value.(int64), args[1].Value.(int64), args[0].Value.(string)}
	if f.rows[key] || f.mode == "inactive" || f.mode == "settings-off" {
		return driver.RowsAffected(0), nil
	}
	f.rows[key] = true
	return driver.RowsAffected(1), nil
}

func outboxTestDB(t *testing.T, mode string) (*pushOutboxFixture, *sql.DB) {
	t.Helper()
	f := &pushOutboxFixture{testConnector: testConnector{&driverState{}}, mode: mode, rows: make(map[testPushKey]bool)}
	db := sql.OpenDB(f)
	db.SetMaxOpenConns(1)
	t.Cleanup(func() { db.Close() })
	return f, db
}

func TestNotificationPushEnqueue(t *testing.T) {
	for _, clause := range []string{
		"IGNORE_ROW_ON_DUPKEY_INDEX(n_push_delivery_outbox (notification_id,user_id,subscription_id))",
		"u.is_active=1 AND u.status='active'", "NVL(us.push_notification_enabled,1)=1", "NVL(np.is_enabled,1)=1",
		"n.is_read=0 AND n.deleted_at IS NULL", "s.user_id=n.user_id", "n.type=:kind",
		"'pending',0," + dbUTC, "INTERVAL '1' DAY",
	} {
		if !strings.Contains(insertPendingPushSQL, clause) {
			t.Fatal("missing outbox condition", clause)
		}
	}
	f, db := outboxTestDB(t, "")
	job := committedPush{db, 42, 44, "like"}
	for range 2 {
		if err := job.enqueue(t.Context()); err != nil {
			t.Fatal(err)
		}
	}
	if len(f.rows) != 3 || f.writes != 6 || f.state.commits != 2 {
		t.Fatalf("unexpected replay rows=%d writes=%d", len(f.rows), f.writes)
	}
	for _, id := range []string{"web", "phone", "tablet"} {
		if !f.rows[testPushKey{44, 42, id}] {
			t.Fatal("missing", id)
		}
	}
	job.notification++
	if err := job.enqueue(t.Context()); err != nil || len(f.rows) != 6 {
		t.Fatal("distinct notification lost")
	}
	job.user++
	if err := job.enqueue(t.Context()); err != nil || len(f.rows) != 9 {
		t.Fatal("distinct recipient lost")
	}
}

func TestNotificationPushRechecksPreferences(t *testing.T) {
	for _, mode := range []string{"likes-off", "push-off", "quiet", "bad-zone", "inactive", "settings-off", "non-community", "read-failure"} {
		t.Run(mode, func(t *testing.T) {
			f, db := outboxTestDB(t, mode)
			job := committedPush{db, 42, 44, "like"}
			if mode == "non-community" {
				job.kind = "login_alert"
			}
			err := job.enqueue(t.Context())
			if (err != nil) != (mode == "read-failure") || len(f.rows) != 0 ||
				(mode != "inactive" && mode != "settings-off" && f.writes != 0) {
				t.Fatal("ineligible notification queued")
			}
		})
	}
}

func TestNotificationPushDoesNotWaitForOutbox(t *testing.T) {
	t.Setenv("NEKO_PUSH_ENQUEUE", "1")
	t.Setenv("GO_B31_ENABLE", "1")
	f, db := outboxTestDB(t, "")
	f.started, f.resume, f.finished = make(chan struct{}), make(chan struct{}, 1), make(chan struct{})
	defer close(f.resume)
	returned := make(chan bool, 1)
	go func() {
		actor := int64(7)
		notice, err := (OracleSessions{db}).storeNotification(t.Context(), notificationInput{ActorID: &actor, UserID: 42, Type: "like"})
		returned <- err == nil && notice != nil && notice.ID == 44
	}()
	select {
	case <-f.started:
		if f.state.commits != 1 || len(f.rows) != 0 {
			t.Fatal("expected only the inbox commit")
		}
	case <-time.After(3 * time.Second):
		t.Fatal("outbox was not scheduled")
	}
	select {
	case ok := <-returned:
		if !ok {
			t.Fatal("failed inbox write")
		}
	case <-time.After(2 * time.Second):
		t.Fatal("blocked on outbox")
	}
	f.resume <- struct{}{}
	select {
	case <-f.finished:
		if len(f.rows) != 3 || f.state.commits != 2 {
			t.Fatal("missing independent outbox commit")
		}
	case <-time.After(3 * time.Second):
		t.Fatal("outbox did not commit")
	}
}

func TestNotificationPushFailureAfterCommit(t *testing.T) {
	t.Setenv("NEKO_PUSH_ENQUEUE", "1")
	t.Setenv("GO_B31_ENABLE", "1")
	f, db := outboxTestDB(t, "write-failure")
	f.finished = make(chan struct{})
	actor := int64(7)
	ctx, cancel := context.WithCancel(t.Context())
	notice, err := (OracleSessions{db}).storeNotification(ctx, notificationInput{ActorID: &actor, UserID: 42, Type: "like", Message: "private"})
	cancel()
	if err != nil || notice == nil || !notice.PushEnabled || notice.ID != 44 {
		t.Fatal("outbox failure changed inbox result")
	}
	select {
	case <-f.finished:
		if f.state.commits != 1 || f.state.rollbacks != 1 || f.reads != 2 || f.writes != 1 {
			t.Fatal("expected inbox commit and independent outbox rollback")
		}
	case <-time.After(5 * time.Second):
		t.Fatal("post-commit job did not run")
	}
}
