package server

import (
	"encoding/json"
	"fmt"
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
