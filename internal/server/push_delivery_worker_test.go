package server

import (
	"bytes"
	"context"
	"database/sql"
	"database/sql/driver"
	"encoding/base64"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net"
	"net/http"
	"net/http/httptest"
	"net/netip"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	webpush "github.com/SherClockHolmes/webpush-go"
)

type testPushKey struct {
	notification, user int64
	subscription       string
}

func testKey(j PushDeliveryJob) testPushKey {
	return testPushKey{j.NotificationID, j.UserID, j.SubscriptionID}
}

type testPushRow struct {
	job         PushDeliveryJob
	target      PushDeliveryTarget
	result      PushDeliveryResult
	next, lease time.Time
}

type testPushStore struct {
	mu   sync.Mutex
	rows map[testPushKey]*testPushRow
}

func (s *testPushStore) enqueue(j PushDeliveryJob, t PushDeliveryTarget) bool {
	s.mu.Lock()
	defer s.mu.Unlock()
	key := testKey(j)
	if s.rows[key] != nil {
		return false
	}
	s.rows[key] = &testPushRow{job: j, target: t, result: PushDeliveryResult{Status: "pending"}}
	return true
}

func (s *testPushStore) Claim(context.Context) (PushDeliveryJob, bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	now := time.Now()
	for _, row := range s.rows {
		if row.result.Status == "pending" && (!now.Before(row.next) || !now.Before(row.job.ExpiresAt)) ||
			row.result.Status == "claimed" && !now.Before(row.lease) {
			row.job.Attempt++
			row.result.Status = "claimed"
			row.lease = now.Add(time.Minute)
			return row.job, true, nil
		}
	}
	return PushDeliveryJob{}, false, nil
}

func (s *testPushStore) Recheck(_ context.Context, j PushDeliveryJob) (PushDeliveryTarget, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	return s.rows[testKey(j)].target, nil
}

func (s *testPushStore) Finish(_ context.Context, j PushDeliveryJob, r PushDeliveryResult) (bool, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	row := s.rows[testKey(j)]
	if row.result.Status != "claimed" || row.job.Attempt != j.Attempt || !time.Now().Before(row.lease) {
		return false, errors.New("stale lease")
	}
	cleaned := r.Gone != nil && row.target == *r.Gone
	if cleaned {
		row.target = PushDeliveryTarget{}
	}
	row.result = r
	row.next = time.Now().Add(r.RetryAfter)
	return cleaned, nil
}

func (s *testPushStore) Backlog(context.Context) (int64, error) {
	s.mu.Lock()
	defer s.mu.Unlock()
	var n int64
	for _, row := range s.rows {
		if row.result.Status == "pending" || row.result.Status == "claimed" {
			n++
		}
	}
	return n, nil
}

type pushFixture struct {
	worker *PushDeliveryWorker
	store  *testPushStore
	row    *testPushRow
	hits   atomic.Int32
}

func newPushFixture(t *testing.T, status int, inspect func(*http.Request)) *pushFixture {
	t.Helper()
	f := new(pushFixture)
	stub := httptest.NewUnstartedServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		f.hits.Add(1)
		if inspect != nil {
			inspect(r)
		}
		if status == 302 {
			w.Header().Set("Location", "/should-not-follow")
		}
		w.WriteHeader(status)
	}))
	stub.EnableHTTP2 = true
	stub.StartTLS()
	t.Cleanup(stub.Close)
	private, public, err := webpush.GenerateVAPIDKeys()
	if err != nil {
		t.Fatal(err)
	}
	_, key, err := webpush.GenerateVAPIDKeys()
	if err != nil {
		t.Fatal(err)
	}
	channels := PushChannels{
		VAPIDPublicKey: public, VAPIDPrivateKey: private, VAPIDContact: "https://site.example/contact",
		FCMProject: "test-project", FCMAccessToken: "fake-oauth",
		APNsTopic: "org.example.app", APNsProviderToken: "fake-jwt",
		configureTransport: func(tr *http.Transport) {
			if tr.Proxy != nil {
				t.Error("unexpected proxy")
			}
			tr.TLSClientConfig = stub.Client().Transport.(*http.Transport).TLSClientConfig.Clone()
			tr.TLSClientConfig.ServerName = "127.0.0.1"
			tr.DialContext = func(ctx context.Context, _, _ string) (net.Conn, error) {
				return (&net.Dialer{}).DialContext(ctx, "tcp", stub.Listener.Addr().String())
			}
		},
	}
	j := PushDeliveryJob{NotificationID: 123, UserID: 7, SubscriptionID: "registration", ExpiresAt: time.Now().Add(time.Hour)}
	target := PushDeliveryTarget{
		UserID: j.UserID, SubscriptionID: j.SubscriptionID, Version: "v1",
		Platform: "web_push", Endpoint: "https://web.push.apple.com/capability",
		P256dh: key, Auth: base64.RawURLEncoding.EncodeToString(make([]byte, 16)),
		Kind: "direct_message", Active: true, ResourceAllowed: true, PushEnabled: true,
		Preferences: defaultNotificationPrefsGo(j.UserID),
	}
	f.store = &testPushStore{rows: make(map[testPushKey]*testPushRow)}
	f.store.enqueue(j, target)
	f.row = f.store.rows[testKey(j)]
	f.worker = &PushDeliveryWorker{Enabled: true, Store: f.store, Channels: channels}
	return f
}

func (f *pushFixture) run(t *testing.T, status string, hits int32) {
	t.Helper()
	worked, err := f.worker.RunOnce(t.Context())
	if err != nil || !worked || f.row.result.Status != status || f.hits.Load() != hits {
		t.Fatalf("worked=%t err=%v status=%s code=%s hits=%d", worked, err, f.row.result.Status, f.row.result.ErrorCode, f.hits.Load())
	}
}

func (f *pushFixture) metrics(t *testing.T, samples ...string) {
	t.Helper()
	output, err := f.worker.RenderMetrics(t.Context())
	if err != nil || strings.Contains(output, "capability") || strings.Contains(output, "fake-") {
		t.Fatal("invalid metric output")
	}
	for _, sample := range samples {
		if !strings.Contains(output, sample+"\n") {
			t.Errorf("missing %s in %s", sample, output)
		}
	}
}

func TestPushDeliveryWebPush(t *testing.T) {
	payload, err := json.Marshal(genericPush())
	if err != nil || string(payload) != `{"title":"NekoTribe","body":"你有新通知","path":"/"}` {
		t.Fatal("unsafe generic payload")
	}
	f := newPushFixture(t, 201, func(r *http.Request) {
		body, err := io.ReadAll(r.Body)
		if err != nil || r.Method != "POST" || r.Host != "web.push.apple.com" ||
			r.Header.Get("Content-Encoding") != "aes128gcm" || !strings.HasPrefix(r.Header.Get("Authorization"), "vapid ") ||
			len(body) < 100 || bytes.Contains(body, []byte("NekoTribe")) {
			t.Error("expected encrypted, signed web push")
		}
	})
	f.metrics(t, "push_delivery_outbox_backlog 1")
	f.run(t, "sent", 1)
	f.metrics(t, "push_delivery_sent_total 1", "push_delivery_outbox_backlog 0")
}

func TestPushDeliveryGone(t *testing.T) {
	for _, code := range []int{404, 410} {
		t.Run(fmt.Sprint(code), func(t *testing.T) {
			f := newPushFixture(t, code, nil)
			f.run(t, "dropped", 1)
			if f.row.target.SubscriptionID != "" || f.row.result.ErrorCode != "gone" {
				t.Fatal("registration not removed")
			}
			f.metrics(t, "push_delivery_gone_cleaned_total 1", `push_delivery_dropped_total{reason="other"} 1`)
		})
	}
	t.Run("renewed", func(t *testing.T) {
		f := newPushFixture(t, 410, nil)
		job, _, _ := f.store.Claim(t.Context())
		old := f.row.target
		f.row.target.Version = "v2"
		cleaned, err := f.store.Finish(t.Context(), job, pushDecision(job, old, pushGone, time.Now()))
		if err != nil || cleaned || f.row.target.Version != "v2" {
			t.Fatal("renewal lost")
		}
	})
}

func TestPushDeliveryRetry(t *testing.T) {
	for _, status := range []int{429, 503} {
		t.Run(fmt.Sprint(status), func(t *testing.T) {
			f := newPushFixture(t, status, nil)
			for attempt := 1; attempt < 5; attempt++ {
				f.run(t, "pending", int32(attempt))
				maxDelay := time.Second << (attempt - 1)
				if d := f.row.result.RetryAfter; d < maxDelay/2 || d >= maxDelay {
					t.Fatalf("out of jitter range: %s", d)
				}
				if worked, err := f.worker.RunOnce(t.Context()); worked || err != nil {
					t.Fatal("retried too early")
				}
				f.row.next = time.Time{}
			}
			f.run(t, "dead", 5)
			if worked, err := f.worker.RunOnce(t.Context()); worked || err != nil {
				t.Fatal("dead job reclaimed")
			}
			f.metrics(t, "push_delivery_retried_total 4", "push_delivery_dead_total 1")
		})
	}
	t.Run("timeout", func(t *testing.T) {
		f := newPushFixture(t, 201, nil)
		f.worker.Channels.configureTransport = func(tr *http.Transport) {
			tr.DialContext = func(context.Context, string, string) (net.Conn, error) { return nil, context.DeadlineExceeded }
		}
		f.run(t, "pending", 0)
	})
	t.Run("expires-before-retry", func(t *testing.T) {
		now := time.Now()
		job := PushDeliveryJob{Attempt: 1, ExpiresAt: now.Add(400 * time.Millisecond)}
		r := pushDecision(job, PushDeliveryTarget{}, pushRetry, now)
		if r.Status != "dropped" || r.ErrorCode != "expired" {
			t.Fatal("retry past TTL")
		}
	})
	t.Run("revoked-on-retry", func(t *testing.T) {
		f := newPushFixture(t, 503, nil)
		f.run(t, "pending", 1)
		f.row.next = time.Time{}
		f.row.target.Blocked = true
		f.run(t, "dropped", 1)
	})
}

func TestPushWorkerPolicy(t *testing.T) {
	for name, change := range map[string]func(*testPushRow){
		"expired":        func(r *testPushRow) { r.job.ExpiresAt = time.Now().Add(-time.Second) },
		"inactive":       func(r *testPushRow) { r.target.Active = false },
		"blocked":        func(r *testPushRow) { r.target.Blocked = true },
		"post-deleted":   func(r *testPushRow) { r.target.Kind = "like"; r.target.ResourceAllowed = false },
		"left-group":     func(r *testPushRow) { r.target.Kind = "group_post"; r.target.ResourceAllowed = false },
		"ownership":      func(r *testPushRow) { r.target.UserID++ },
		"replaced":       func(r *testPushRow) { r.target.SubscriptionID = "other" },
		"disabled":       func(r *testPushRow) { r.target.PushEnabled = false },
		"push-opt-out":   func(r *testPushRow) { r.target.Preferences.PushEnabled = false },
		"direct-opt-out": func(r *testPushRow) { r.target.Preferences.DirectMessages = false },
		"unknown":        func(r *testPushRow) { r.target.Kind = "private_document" },
		"quiet": func(r *testPushRow) {
			p := &r.target.Preferences
			p.QuietHoursEnabled = true
			p.QuietEnd = p.QuietStart
		},
		"invalid-zone": func(r *testPushRow) { p := &r.target.Preferences; p.QuietHoursEnabled = true; p.Timezone = "../etc" },
	} {
		t.Run(name, func(t *testing.T) {
			f := newPushFixture(t, 201, nil)
			change(f.row)
			f.run(t, "dropped", 0)
		})
	}
}

func TestPushChannelBoundary(t *testing.T) {
	for _, ep := range []string{"https://127.0.0.1/send", "https://10.0.0.1/x", "https://[::1]/x", "https://169.254.169.254/latest", "https://web.push.apple.com@localhost/x", "http://web.push.apple.com/x"} {
		f := newPushFixture(t, 201, nil)
		f.row.target.Endpoint = ep
		f.run(t, "dropped", 0)
	}
	resolver := linkPreviewService{lookup: func(context.Context, string, string) ([]netip.Addr, error) {
		return []netip.Addr{netip.MustParseAddr("1.1.1.1"), netip.MustParseAddr("192.168.0.1")}, nil
	}}
	if _, err := resolver.publicIP(t.Context(), "web.push.apple.com"); !errors.Is(err, errLinkPreviewBlocked) {
		t.Fatal("accepted mixed private DNS answers")
	}
	f := newPushFixture(t, 302, nil)
	f.run(t, "dead", 1)
}

func TestPushChannelNative(t *testing.T) {
	const token = "abc:opaque"
	device := strings.Repeat("ab", 32)
	for _, platform := range []string{"fcm", "apns"} {
		t.Run(platform, func(t *testing.T) {
			f := newPushFixture(t, 200, func(r *http.Request) {
				body, err := io.ReadAll(r.Body)
				if err != nil || r.Method != "POST" || r.Header.Get("Content-Type") != "application/json" || !json.Valid(body) {
					t.Error("invalid native request")
					return
				}
				if platform == "fcm" {
					var envelope struct {
						Message fcmMessage `json:"message"`
					}
					if r.Host != "fcm.googleapis.com" || r.URL.Path != "/v1/projects/test-project/messages:send" ||
						r.Header.Get("Authorization") != "Bearer fake-oauth" || json.Unmarshal(body, &envelope) != nil ||
						envelope.Message.Token != token || envelope.Message.Notification != genericPush().pushAlert ||
						envelope.Message.Data["path"] != "/" || len(envelope.Message.Data) != 1 || envelope.Message.Android["ttl"] == "" {
						t.Error("invalid FCM v1 message")
					}
				} else if r.Host != "api.push.apple.com" || r.URL.Path != "/3/device/"+device || r.ProtoMajor != 2 ||
					r.Header.Get("Authorization") != "bearer fake-jwt" || r.Header.Get("apns-topic") != "org.example.app" ||
					r.Header.Get("apns-push-type") != "alert" || r.Header.Get("apns-expiration") == "" ||
					string(body) != `{"aps":{"alert":{"title":"NekoTribe","body":"你有新通知"}},"path":"/"}` {
					t.Error("invalid APNs alert")
				}
			})
			f.row.target.Platform = platform
			f.row.target.DeviceToken = token
			if platform == "apns" {
				f.row.target.DeviceToken = device
			}
			f.run(t, "sent", 1)
		})
		t.Run(platform+"-unconfigured", func(t *testing.T) {
			f := newPushFixture(t, 200, nil)
			f.row.target.Platform = platform
			f.worker.Channels.FCMAccessToken = ""
			f.worker.Channels.APNsProviderToken = ""
			f.run(t, "dropped", 0)
			f.metrics(t, `push_delivery_dropped_total{reason="unconfigured"} 1`)
		})
	}
}

func TestPushWorkerIdempotency(t *testing.T) {
	f := newPushFixture(t, 201, nil)
	j, target := f.row.job, f.row.target
	if f.store.enqueue(j, target) {
		t.Fatal("duplicate accepted")
	}
	var wg sync.WaitGroup
	for range 8 {
		wg.Go(func() {
			if _, err := f.worker.RunOnce(t.Context()); err != nil {
				t.Error(err)
			}
		})
	}
	wg.Wait()
	if f.hits.Load() != 1 || f.row.result.Status != "sent" || f.store.enqueue(j, target) {
		t.Fatal("duplicate delivery")
	}
	for i := range 3 {
		other := j
		switch i {
		case 0:
			other.NotificationID++
		case 1:
			other.UserID++
		case 2:
			other.SubscriptionID += "2"
		}
		if !f.store.enqueue(other, target) {
			t.Fatal("independent triple rejected")
		}
	}
}

func TestPushWorkerLeaseAndDefault(t *testing.T) {
	f := newPushFixture(t, 201, nil)
	f.worker.Enabled = false
	if worked, err := f.worker.RunOnce(t.Context()); err != nil || worked || f.row.job.Attempt != 0 {
		t.Fatal("disabled worker claimed a job")
	}
	stale, _, _ := f.store.Claim(t.Context())
	f.row.lease = time.Time{}
	current, ok, err := f.store.Claim(t.Context())
	if !ok || err != nil || current.Attempt != 2 {
		t.Fatal("lease not recovered")
	}
	if _, err = f.store.Finish(t.Context(), stale, PushDeliveryResult{Status: "dead"}); err == nil {
		t.Fatal("stale writer accepted")
	}
	f.row.lease = time.Time{}
	f.row.job.Attempt = 5
	f.worker.Enabled = true
	f.run(t, "dead", 0)
}

type pushSQLFixture struct {
	testConnector
	writes []string
}

func (p *pushSQLFixture) Connect(context.Context) (driver.Conn, error) {
	return &pushSQLConn{&testConn{p.state}, p}, nil
}

type pushSQLConn struct {
	*testConn
	fixture *pushSQLFixture
}

func (c *pushSQLConn) QueryContext(_ context.Context, q string, args []driver.NamedValue) (driver.Rows, error) {
	switch {
	case strings.Contains(q, "FOR UPDATE SKIP LOCKED") && strings.Contains(q, pushDueSQL):
		now := time.Now()
		return &alertRows{values: []driver.Value{int64(123), int64(7), "registration", int64(1), now.Add(time.Hour), now}}, nil
	case q == pushRecheckSQL && len(args) == 4 && args[3].Value == int64(2):
		return &alertRows{values: []driver.Value{int64(7), "registration", "fcm", nil, nil, nil, "device", "version", "direct_message",
			1, 0, 1, 1, 1, 1, 1, 1, 1, 1, 1, 0, "22:00", "07:00", "UTC"}}, nil
	}
	return nil, errors.New("unexpected push query or lease")
}

func (c *pushSQLConn) ExecContext(_ context.Context, q string, args []driver.NamedValue) (driver.Result, error) {
	c.fixture.writes = append(c.fixture.writes, q)
	if strings.HasPrefix(q, "UPDATE n_push_delivery_outbox") && !strings.Contains(q, "updated_at="+dbUTC) {
		return nil, errors.New("push state change missing UTC timestamp")
	}
	switch {
	case strings.Contains(q, "attempt_count=attempt_count+1") && len(args) == 4:
	case strings.Contains(q, pushOwnedSQL) && len(args) == 7:
		if c.state.fail == "stale" {
			return driver.RowsAffected(0), nil
		}
	case strings.Contains(q, "DELETE FROM n_push_subscriptions") && strings.Contains(q, pushVersionSQL) && len(args) == 8:
		if c.state.fail == "delete" {
			return nil, errors.New("cleanup failed")
		}
	default:
		return nil, errors.New("unexpected push update")
	}
	return driver.RowsAffected(1), nil
}

func TestPushDeliveryOracleTransaction(t *testing.T) {
	for _, mode := range []string{"commit-both", "stale", "delete"} {
		t.Run(mode, func(t *testing.T) {
			fixture := &pushSQLFixture{testConnector: testConnector{&driverState{fail: mode}}}
			db := sql.OpenDB(fixture)
			defer db.Close()
			store := OraclePushDeliveryStore{DB: db}
			j, ok, err := store.Claim(t.Context())
			if err != nil || !ok || j.Attempt != 2 || !j.ExpiresAt.After(time.Now()) || fixture.state.commits != 1 {
				t.Fatalf("claim failed: %v", err)
			}
			target, err := store.Recheck(t.Context(), j)
			if err != nil || !target.allowed(j, time.Now()) || target.DeviceToken != "device" {
				t.Fatalf("recheck failed: %v", err)
			}
			cleaned, err := store.Finish(t.Context(), j, pushDecision(j, target, pushGone, time.Now()))
			if mode == "commit-both" {
				if !cleaned || err != nil || fixture.state.commits != 2 || fixture.state.rollbacks != 0 || len(fixture.writes) != 3 {
					t.Fatalf("incomplete transaction: %v", err)
				}
				return
			}
			if err == nil || cleaned || fixture.state.commits != 1 || fixture.state.rollbacks != 1 ||
				(mode == "stale" && len(fixture.writes) != 2) || (mode == "delete" && len(fixture.writes) != 3) {
				t.Fatal("stale or failed transaction not rolled back")
			}
		})
	}
}
