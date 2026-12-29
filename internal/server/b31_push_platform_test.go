package server

import (
	"context"
	"database/sql"
	"database/sql/driver"
	"encoding/json"
	"errors"
	"fmt"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

const testRegistrationKey = "BBERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERERE"
const testRegistrationAuth = "IiIiIiIiIiIiIiIiIiIiIg"
const testRegistrationWeb = `{"endpoint":"https://fcm.googleapis.com/fcm/send/device","keys":{"p256dh":"` + testRegistrationKey + `","auth":"` + testRegistrationAuth + `"}}`

func TestB31PushPlatformLifecycle(t *testing.T) {
	t.Setenv("GO_B31_ENABLE", "1")
	codec, tokens := fixture(t)
	handler := NewHandler(codec, store(), CorsPolicy{})
	const path = "/api/v2/push/subscriptions"
	const fcm = "opaque:device_token"
	apns := strings.Repeat("AB", 32)
	request := func(method, suffix, body string, status int) string {
		t.Helper()
		req := httptest.NewRequest(method, path+suffix, strings.NewReader(body))
		req.Header.Set("Authorization", "Bearer "+tokens["access-hs256"])
		w := httptest.NewRecorder()
		handler.ServeHTTP(w, req)
		if w.Code != status {
			t.Fatalf("%s expected %d got %d", method, status, w.Code)
		}
		result := w.Body.String()
		if status == 200 && method != "DELETE" {
			if strings.Contains(result, `"platform":"web_push"`) &&
				(!strings.Contains(result, `"endpoint":"https://fcm.googleapis.com"`) ||
					!strings.Contains(result, `"endpointHash":"5add47b3344f98d2b587d5260d21dcbfa6a616eb3d833205abe5aabaa9f16fed"`) ||
					strings.Contains(result, "/fcm/send/device") || strings.Contains(result, `"hasDeviceToken":false`)) {
				t.Fatal("web receipt must only expose origin and SHA-256")
			}
			native := strings.Count(result, `"platform":"apns"`) + strings.Count(result, `"platform":"fcm"`)
			if strings.Count(result, `"endpointHash":null`) != native || strings.Count(result, `"hasDeviceToken":true`) != native || strings.Count(result, `"endpoint":""`) != native {
				t.Fatal("invalid native receipt")
			}
		}
		for _, secret := range []string{fcm, apns, strings.ToLower(apns), testRegistrationKey, testRegistrationAuth, `"deviceToken"`, `"p256dh"`, `"auth"`} {
			if strings.Contains(result, secret) {
				t.Fatal("registration secret reflected")
			}
		}
		return result
	}
	registered := map[string]string{}
	for platform, body := range map[string]string{
		"web_push": testRegistrationWeb,
		"fcm":      fmt.Sprintf(`{"platform":"fcm","deviceToken":%q,"userAgent":%q}`, fcm, fcm),
		"apns":     fmt.Sprintf(`{"platform":"apns","deviceToken":%q}`, apns),
	} {
		for i := range 2 {
			var reply struct {
				Data b31PushSubscription `json:"data"`
			}
			if i == 1 && platform == "apns" {
				body = strings.Replace(body, apns, strings.ToLower(apns), 1)
			}
			if json.Unmarshal([]byte(request("POST", "", body, 200)), &reply) != nil || reply.Data.ID == "" ||
				reply.Data.Platform != platform || reply.Data.HasDeviceToken != (platform != "web_push") || i == 1 && registered[platform] != reply.Data.ID {
				t.Fatal("invalid subscription receipt", platform)
			}
			registered[platform] = reply.Data.ID
		}
	}
	var list struct {
		Data []b31PushSubscription `json:"data"`
	}
	if json.Unmarshal([]byte(request("GET", "", "", 200)), &list) != nil || len(list.Data) != 3 {
		t.Fatal("expected three subscriptions")
	}
	for _, sub := range list.Data {
		if registered[sub.Platform] != sub.ID || sub.Platform != "web_push" && (sub.Endpoint != "" || !sub.HasDeviceToken) {
			t.Fatal("invalid list entry")
		}
	}
	for _, id := range registered {
		request("DELETE", "/"+id, "", 200)
		request("DELETE", "/"+id, "", 404)
	}
	if !validPushDeviceToken("fcm", strings.Repeat("a", 4000)) {
		t.Fatal("4000-byte FCM token rejected")
	}
	for _, bad := range []string{
		`{"platform":"web_push","deviceToken":"x"}`, `{"platform":"bad","deviceToken":"token"}`,
		`{"platform":"apns","deviceToken":"abc"}`, `{"platform":"fcm","deviceToken":"https://host"}`,
		`{"platform":"fcm","deviceToken":"a","endpoint":"https://example.org"}`,
		`{"platform":"fcm","deviceToken":"a","keys":{}}`, `{"platform":"fcm","deviceToken":null}`,
		fmt.Sprintf(`{"platform":"fcm","deviceToken":%q}`, strings.Repeat("a", 4001)),
	} {
		request("POST", "", bad, 422)
	}
}

func TestB31PushPlatformQuotaAndOwnership(t *testing.T) {
	rt := newB31Runtime()
	for i := range 10 {
		token := fmt.Sprintf("token:%d", i)
		platform := "fcm"
		if i == 0 {
			platform, token = "apns", strings.Repeat("AB", 32)
		}
		body := map[string]interface{}{"platform": platform, "deviceToken": token}
		sub, code, _ := rt.upsertPushSubscription(7, body, "")
		if code != 0 || sub == nil {
			t.Fatal("registration denied")
		}
		if i == 0 {
			body["deviceToken"] = strings.ToLower(token)
		}
		if _, code, _ := rt.upsertPushSubscription(8, body, ""); code != 42201 || rt.deletePushSubscription(8, sub.ID) {
			t.Fatal("foreign token accepted")
		}
		again, code, _ := rt.upsertPushSubscription(7, body, "")
		if code != 0 || again.ID != sub.ID {
			t.Fatal("renewal rejected")
		}
	}
	body := map[string]interface{}{"platform": "fcm", "deviceToken": "rotated"}
	if _, code, _ := rt.upsertPushSubscription(7, body, ""); code != 42201 {
		t.Fatal("quota not applied across platforms")
	}
	if !rt.deletePushSubscription(7, rt.listPushSubscriptions(7)[0].ID) {
		t.Fatal("revoke failed")
	}
	if _, code, _ := rt.upsertPushSubscription(7, body, ""); code != 0 {
		t.Fatal("new binding failed")
	}
}

type mobilePushConnector struct {
	testConnector
	id, platform, token string
	locked, renewed     bool
}

func (m *mobilePushConnector) Connect(context.Context) (driver.Conn, error) {
	return &mobilePushConn{&testConn{m.state}, m}, nil
}

type mobilePushConn struct {
	*testConn
	m *mobilePushConnector
}

func (c *mobilePushConn) QueryContext(_ context.Context, q string, args []driver.NamedValue) (driver.Rows, error) {
	m := c.m
	switch {
	case strings.Contains(q, "FOR UPDATE WAIT 5"):
		m.locked = true
		return &pushWriteRows{args[0].Value}, nil
	case strings.HasPrefix(q, pushPublicSQL):
		if strings.Contains(q, "device_token") || strings.Contains(q, "auth_secret") || strings.Contains(q, "p256dh") {
			return nil, errors.New("secret in public projection")
		}
		now := time.Now()
		return &alertRows{values: []driver.Value{m.id, args[len(args)-1].Value, m.platform, nil, nil, now, now}}, nil
	case m.locked && strings.Contains(q, "AND device_token = :device_token") && args[1].Value == m.platform && args[2].Value == m.token:
		if m.id != "" {
			return &pushWriteRows{m.id}, nil
		}
		return &pushWriteRows{}, nil
	case m.locked && strings.Contains(q, "COUNT(*) FROM n_push_subscriptions"):
		return &pushWriteRows{int64(0)}, nil
	}
	return nil, errors.New("unexpected subscription query")
}

func (c *mobilePushConn) ExecContext(_ context.Context, q string, args []driver.NamedValue) (driver.Result, error) {
	m := c.m
	if !m.locked {
		return nil, errors.New("missing lock")
	}
	m.locked = false
	switch {
	case strings.HasPrefix(q, "INSERT") && strings.Contains(q, "platform,device_token") &&
		args[2].Value == m.platform && args[3].Value == m.token && args[4].Value == "native:"+args[0].Value.(string):
		if m.state.fail == "conflict" {
			return nil, errors.New("ORA-00001: private database error")
		}
		m.id = args[0].Value.(string)
	case strings.HasPrefix(q, "UPDATE") && args[0].Value == m.id && args[3].Value == m.token:
		m.renewed = true
	case strings.HasPrefix(q, "DELETE") && args[0].Value == m.id:
		m.id = ""
	default:
		return nil, errors.New("unexpected write")
	}
	return driver.RowsAffected(1), nil
}

func TestB31PushOracleMobile(t *testing.T) {
	codec, tokens := fixture(t)
	for platform, token := range map[string]string{"fcm": "Token:App", "apns": strings.Repeat("ab", 32)} {
		t.Run(platform, func(t *testing.T) {
			m := &mobilePushConnector{testConnector: testConnector{&driverState{fail: "conflict"}}, platform: platform, token: token}
			db := sql.OpenDB(m)
			defer db.Close()
			conn, err := db.Conn(t.Context())
			if err != nil {
				t.Fatal(err)
			}
			defer conn.Close()
			request := func(method string, status int) {
				t.Helper()
				req := httptest.NewRequest(method, "/api/v2/push/subscriptions", strings.NewReader(fmt.Sprintf(`{"platform":%q,"deviceToken":%q}`, platform, token)))
				req.Header.Set("Authorization", "Bearer "+tokens["access-hs256"])
				w := httptest.NewRecorder()
				switch method {
				case "POST":
					b31OracleUpsertPushSub(w, req, codec, store(), conn)
				case "GET":
					b31OracleListPushSubs(w, req, codec, store(), conn)
				case "DELETE":
					b31OracleDeletePushSub(w, req, codec, store(), conn, m.id)
				}
				body := w.Body.String()
				if w.Code != status || strings.Contains(body, token) || strings.Contains(body, "private database") ||
					status == 422 && !strings.Contains(body, "42201") ||
					status == 200 && method != "DELETE" && !strings.Contains(body, `"hasDeviceToken":true`) {
					t.Fatalf("invalid %s response status %d", method, w.Code)
				}
			}
			request("POST", 422)
			m.state.fail = ""
			request("POST", 200)
			request("POST", 200)
			request("GET", 200)
			request("DELETE", 200)
			if !m.renewed || m.id != "" || m.state.commits != 3 || m.state.rollbacks != 1 {
				t.Fatal("unexpected subscription transactions")
			}
		})
	}
}
