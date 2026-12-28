package server

import (
	"context"
	"database/sql"
	"database/sql/driver"
	"errors"
	"encoding/json"
	"fmt"
	"io"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func TestB31PushPrefsDefaultOffGate(t *testing.T) {
	t.Setenv("GO_B31_ENABLE", "0")
	codec, tokens := fixture(t)
	req := httptest.NewRequest("GET", "/api/v2/push/subscriptions", nil)
	req.Header.Set("Authorization", "Bearer "+tokens["access-hs256"])
	w := httptest.NewRecorder()
	NewHandler(codec, store(), CorsPolicy{}).ServeHTTP(w, req)
	if w.Code != 404 {
		t.Fatalf("expected 404 when disabled, got %d", w.Code)
	}
}

func TestB31PushSSRFKeysQuotaAndOwnerDelete(t *testing.T) {
	t.Setenv("GO_B31_ENABLE", "1")
	codec, tokens := fixture(t)
	handler := NewHandler(codec, store(), CorsPolicy{})
	validP256 := "BBERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERE"
	validAuth := "IiIiIiIiIiIiIiIiIiIiIg"

	invalidURLs := []string{
		"http://fcm.googleapis.com/fcm/send/insecure",
		"https://user:pass@fcm.googleapis.com/fcm/send/creds",
		"https://127.0.0.1/push",
		"https://10.0.0.5/push",
		"https://172.16.0.1/push",
		"https://192.168.1.10/push",
		"https://100.64.0.1/push",
		"https://169.254.169.254/latest/meta-data",
		"https://[::1]/push",
		"https://[::ffff:127.0.0.1]/push",
		"https://[fc00::1]/push",
		"https://[fe80::1]/push",
		"https://localhost/push",
		"https://push.service.local/notify",
		"https://push.cluster.internal/notify",
		"https://8.8.8.8/push",
		"https://fcm.googleapis.com:8443/fcm/send/custom-port",
	}
	for _, u := range invalidURLs {
		body := fmt.Sprintf(`{"endpoint":%q,"keys":{"p256dh":%q,"auth":%q}}`, u, validP256, validAuth)
		req := httptest.NewRequest("POST", "/api/v2/push/subscriptions", strings.NewReader(body))
		req.Header.Set("Authorization", "Bearer "+tokens["access-hs256"])
		w := httptest.NewRecorder()
		handler.ServeHTTP(w, req)
		if w.Code != 422 {
			t.Fatalf("expected 422 for %s, got %d (%s)", u, w.Code, w.Body.String())
		}
	}

	var firstID string
	for i := 0; i < 10; i++ {
		ep := fmt.Sprintf("https://fcm.googleapis.com/fcm/send/ep-%d", i)
		body := fmt.Sprintf(`{"endpoint":%q,"keys":{"p256dh":%q,"auth":%q}}`, ep, validP256, validAuth)
		req := httptest.NewRequest("POST", "/api/v2/push/subscriptions", strings.NewReader(body))
		req.Header.Set("Authorization", "Bearer "+tokens["access-hs256"])
		w := httptest.NewRecorder()
		handler.ServeHTTP(w, req)
		if w.Code != 200 {
			t.Fatalf("sub %d failed: %d %s", i, w.Code, w.Body.String())
		}
		if i == 0 {
			var resp struct {
				Data struct {
					ID string `json:"id"`
				} `json:"data"`
			}
			_ = json.Unmarshal(w.Body.Bytes(), &resp)
			firstID = resp.Data.ID
		}
	}

	// 11th must fail 42201
	req11 := httptest.NewRequest("POST", "/api/v2/push/subscriptions",
		strings.NewReader(fmt.Sprintf(`{"endpoint":"https://fcm.googleapis.com/fcm/send/ep-10","keys":{"p256dh":%q,"auth":%q}}`, validP256, validAuth)))
	req11.Header.Set("Authorization", "Bearer "+tokens["access-hs256"])
	w11 := httptest.NewRecorder()
	handler.ServeHTTP(w11, req11)
	if w11.Code != 422 {
		t.Fatalf("expected 422 for 11th subscription, got %d", w11.Code)
	}

	// Missing/non-owned delete returns 404
	reqDelMiss := httptest.NewRequest("DELETE", "/api/v2/push/subscriptions/nonexistent-id", nil)
	reqDelMiss.Header.Set("Authorization", "Bearer "+tokens["access-hs256"])
	wDelMiss := httptest.NewRecorder()
	handler.ServeHTTP(wDelMiss, reqDelMiss)
	if wDelMiss.Code != 404 {
		t.Fatalf("expected 404 for unknown subscription, got %d", wDelMiss.Code)
	}

	reqDel := httptest.NewRequest("DELETE", "/api/v2/push/subscriptions/"+firstID, nil)
	reqDel.Header.Set("Authorization", "Bearer "+tokens["access-hs256"])
	wDel := httptest.NewRecorder()
	handler.ServeHTTP(wDel, reqDel)
	if wDel.Code != 200 {
		t.Fatalf("expected 200 deleting owned subscription, got %d", wDel.Code)
	}
}

func TestB31NotificationPrefsAndQuietHours(t *testing.T) {
	t.Setenv("GO_B31_ENABLE", "1")
	codec, tokens := fixture(t)
	handler := NewHandler(codec, store(), CorsPolicy{})

	req := httptest.NewRequest("PATCH", "/api/v2/notifications/preferences",
		strings.NewReader(`{"quietHoursEnabled":true,"quietStart":"22:00","quietEnd":"07:00","timezone":"Asia/Shanghai"}`))
	req.Header.Set("Authorization", "Bearer "+tokens["access-hs256"])
	w := httptest.NewRecorder()
	handler.ServeHTTP(w, req)
	if w.Code != 200 {
		t.Fatalf("patch prefs failed: %d %s", w.Code, w.Body.String())
	}

	prefs := b31NotificationPrefs{
		QuietHoursEnabled: true,
		QuietStart:        "22:00",
		QuietEnd:          "07:00",
		Timezone:          "Asia/Shanghai",
	}
	inEvening, _ := time.Parse(time.RFC3339, "2026-12-01T15:30:00Z")
	inMorning, _ := time.Parse(time.RFC3339, "2026-12-01T22:59:00Z")
	outEnd, _ := time.Parse(time.RFC3339, "2026-12-01T23:00:00Z")
	if inside, err := isInQuietHoursGo(inEvening, prefs); err != nil || !inside {
		t.Fatalf("expected inside at 23:30 Asia/Shanghai, got %v %v", inside, err)
	}
	if inside, err := isInQuietHoursGo(inMorning, prefs); err != nil || !inside {
		t.Fatalf("expected inside at 06:59 Asia/Shanghai, got %v %v", inside, err)
	}
	if inside, err := isInQuietHoursGo(outEnd, prefs); err != nil || inside {
		t.Fatalf("expected outside at 07:00 Asia/Shanghai, got %v %v", inside, err)
	}
}

func TestPushEndpointOwnershipAcrossAccounts(t *testing.T) {
	rt := newB31Runtime()
	input := map[string]interface{}{
		"endpoint": "https://PUSH.example.org.:443/tmp/%2e%2e/Device?a=B#ignore",
		"keys": map[string]interface{}{
			"p256dh": "BBERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERE",
			"auth":   "IiIiIiIiIiIiIiIiIiIiIg",
		},
	}
	first, code, _ := rt.upsertPushSubscription(7, input, "original")
	if code != 0 || first.Endpoint != "https://push.example.org/Device?a=B" {
		t.Fatal("canonical registration failed")
	}
	input["endpoint"] = first.Endpoint
	if other, code, _ := rt.upsertPushSubscription(8, input, "other"); code != 42201 || other != nil {
		t.Fatal("conflicting registration accepted")
	}
	if len(rt.listPushSubscriptions(8)) != 0 || rt.listPushSubscriptions(7)[0].UserAgent != "original" {
		t.Fatal("the conflict modified a subscription")
	}
	if renewed, code, _ := rt.upsertPushSubscription(7, input, "owner"); code != 0 || renewed.ID != first.ID {
		t.Fatal("owner renewal failed")
	}
	if !rt.deletePushSubscription(7, first.ID) {
		t.Fatal("owner removal failed")
	}
	if next, code, _ := rt.upsertPushSubscription(8, input, "new"); code != 0 || next.ID == first.ID {
		t.Fatal("new registration after removal failed")
	}
}

type pushWriteConnector struct{ conn *pushWriteConn }

func (c pushWriteConnector) Connect(context.Context) (driver.Conn, error) { return c.conn, nil }
func (pushWriteConnector) Driver() driver.Driver                         { return testDriver{} }

type pushWriteConn struct {
	*testConn
	steps   []string
	removed int64
	busy    bool
	race    bool
}

type pushWriteRows struct{ value driver.Value }

func (*pushWriteRows) Columns() []string { return []string{"VALUE"} }
func (*pushWriteRows) Close() error      { return nil }
func (r *pushWriteRows) Next(dest []driver.Value) error {
	if r.value == nil {
		return io.EOF
	}
	dest[0], r.value = r.value, nil
	return nil
}

func (c *pushWriteConn) QueryContext(_ context.Context, query string, args []driver.NamedValue) (driver.Rows, error) {
	if len(args) == 0 || args[0].Name != "user_id" {
		return nil, errors.New("missing account bind")
	}
	var rows pushWriteRows
	switch {
	case strings.Contains(query, "FROM n_users WHERE user_id = :user_id FOR UPDATE WAIT 5"):
		c.steps = append(c.steps, "lock")
		if c.busy {
			return nil, errors.New("lock timeout")
		}
		rows.value = args[0].Value
	case strings.Contains(query, "AND endpoint = :endpoint"):
		c.steps = append(c.steps, "lookup")
	case strings.Contains(query, "COUNT(*) FROM n_push_subscriptions"):
		c.steps = append(c.steps, "count")
		rows.value = int64(10)
		if c.race {
			rows.value = int64(0)
		}
	default:
		return nil, errors.New("unexpected query")
	}
	return &rows, nil
}

func (c *pushWriteConn) ExecContext(_ context.Context, query string, args []driver.NamedValue) (driver.Result, error) {
	if c.race && strings.Contains(query, "/*+ IGNORE_ROW_ON_DUPKEY_INDEX(n_push_subscriptions, uq_push_endpoint) */") {
		c.steps = append(c.steps, "insert")
		return driver.RowsAffected(0), nil
	}
	if !strings.Contains(query, "DELETE FROM n_push_subscriptions WHERE subscription_id = :id AND user_id = :user_id") ||
		len(args) != 2 || args[0].Value != "device" || args[1].Name != "user_id" {
		return nil, errors.New("unexpected write")
	}
	c.steps = append(c.steps, "delete")
	return driver.RowsAffected(c.removed), nil
}

func TestB31PushTransactionOwnershipAndReceipts(t *testing.T) {
	codec, tokens := fixture(t)
	const body = `{"endpoint":"https://push.example.org/device/registration","keys":{"p256dh":"BBERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERE","auth":"IiIiIiIiIiIiIiIiIiIiIg"}}`
	for _, tc := range []struct {
		method, steps string
		busy          bool
		removed       int64
		status        int
	}{
		{"POST", "lock,lookup,count", false, 0, 422},
		{"POST", "lock,lookup,count,insert", false, 0, 422},
		{"POST", "lock", true, 0, 503},
		{"DELETE", "lock,delete", false, 1, 200},
		{"DELETE", "lock,delete", false, 0, 404},
		{"DELETE", "lock,delete", false, 2, 503},
		{"DELETE", "lock", true, 0, 503},
	} {
		state := &driverState{}
		driverConn := &pushWriteConn{testConn: &testConn{state}, busy: tc.busy, removed: tc.removed, race: strings.HasSuffix(tc.steps, ",insert")}
		db := sql.OpenDB(pushWriteConnector{driverConn})
		conn, err := db.Conn(context.Background())
		if err != nil {
			t.Fatal(err)
		}
		req := httptest.NewRequest(tc.method, "/api/v2/push/subscriptions", strings.NewReader(body))
		req.Header.Set("Authorization", "Bearer "+tokens["access-hs256"])
		w := httptest.NewRecorder()
		if tc.method == "POST" {
			b31OracleUpsertPushSub(w, req, codec, store(), conn)
		} else {
			b31OracleDeletePushSub(w, req, codec, store(), conn, "device")
		}
		conn.Close()
		db.Close()
		if w.Code != tc.status || strings.Join(driverConn.steps, ",") != tc.steps ||
			(state.commits == 1) != (tc.status == 200) || state.commits+state.rollbacks != 1 {
			t.Fatalf("%+v got status %d steps %v commits %d rollbacks %d", tc, w.Code, driverConn.steps, state.commits, state.rollbacks)
		}
	}
}
