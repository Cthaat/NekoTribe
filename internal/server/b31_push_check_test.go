package server

import (
	"bytes"
	"context"
	"crypto/sha256"
	"encoding/base64"
	"fmt"
	"io"
	"net/http"
	"strings"
	"testing"
	"time"

	webpush "github.com/SherClockHolmes/webpush-go"
)

func TestPushCheckProviderBoundary(t *testing.T) {
	for _, endpoint := range []string{
		"https://fcm.googleapis.com/fcm/send/abc:xyz",
		"https://updates.push.services.mozilla.com/wpush/v2/xyz",
		"https://web.push.apple.com/xyz",
	} {
		host, err := checkPushHost(endpoint)
		if err != nil || host == "" {
			t.Fatal("expected supported route")
		}
		client := checkPushClient(host)
		transport := client.Transport.(*http.Transport)
		if transport.Proxy != nil || client.CheckRedirect(nil, nil) != http.ErrUseLastResponse {
			t.Fatal("redirects and proxies must be disabled")
		}
		if _, err := transport.DialContext(t.Context(), "tcp", "127.0.0.1:443"); err == nil {
			t.Fatal("unexpected dial target")
		}
	}
	for _, endpoint := range []string{
		"http://web.push.apple.com/t", "https://web.push.apple.com:443/t",
		"https://web.push.apple.com@localhost/t", "https://x@web.push.apple.com/t",
		"https://fcm.googleapis.com.evil.invalid/fcm/send/t", "https://fcm.googleapis.com/other/t",
		"https://web.push.apple.com/t?", "https://web.push.apple.com/t#",
		"https://web.push.apple.com/%32", "https://web.push.apple.com/a/../b",
		"https://web.push.apple.com/", "https://127.0.0.1/t",
	} {
		if _, err := checkPushHost(endpoint); err == nil {
			t.Fatal("accepted an unsupported endpoint")
		}
	}
}

func TestPushCheckOffByDefault(t *testing.T) {
	t.Setenv("NEKO_B31_PUSH_CHECK", "")
	var output bytes.Buffer
	if RunPushCheck(t.Context(), strings.NewReader(""), &output) == nil || output.Len() != 0 {
		t.Fatal("disabled diagnostic started")
	}
}

type pushCheckHTTP func(*http.Request) (*http.Response, error)

func (do pushCheckHTTP) Do(r *http.Request) (*http.Response, error) { return do(r) }

func TestPushCheckReceipt(t *testing.T) {
	private, public, err := webpush.GenerateVAPIDKeys()
	if err != nil {
		t.Fatal(err)
	}
	_, key, err := webpush.GenerateVAPIDKeys()
	if err != nil {
		t.Fatal(err)
	}
	sender := pushCheckSender{public, private, "https://community.example/contact"}
	if !sender.valid() || (pushCheckSender{key, private, sender.contact}).valid() {
		t.Fatal("invalid VAPID pair check")
	}
	sub := b31PushSubscription{
		UserID: 7, ID: b31NewID(), Endpoint: "https://web.push.apple.com/opaque",
		p256dh: key, auth: base64.RawURLEncoding.EncodeToString(make([]byte, 16)),
	}
	now := time.Now()
	prefix := fmt.Sprintf("v1.7.%s.client_1.%s.%d", sub.ID, b31NewID(), now.Unix()+110)
	ticket := fmt.Sprintf("%s.%x", prefix, sha256.Sum256([]byte(strings.Join([]string{
		prefix, sub.Endpoint, key, sub.auth, public,
	}, "\n"))))
	for _, tc := range []struct {
		ticket, owner string
		at            time.Time
	}{{ticket, "8", now}, {ticket, "7", now.Add(110 * time.Second)}, {ticket, "7", now.Add(-time.Minute)}, {ticket + ".", "7", now}} {
		if _, err := parsePushCheck(tc.ticket, tc.owner, tc.at); err == nil {
			t.Fatal("bad ticket")
		}
	}
	for _, mode := range []string{"ok", "changed", "denied", "revoked", "redirect", "rejected", "wrong", "cancel"} {
		t.Run(mode, func(t *testing.T) {
			req, err := parsePushCheck(ticket, "7", now)
			if err != nil {
				t.Fatal(err)
			}
			lines := make(chan string, 1)
			var output bytes.Buffer
			reads, calls := 0, 0
			ctx, cancel := context.WithCancel(t.Context())
			defer cancel()
			read := func(context.Context, pushCheckRequest) (b31PushSubscription, error) {
				reads++
				if mode == "denied" || (mode == "revoked" && reads == 2) {
					return b31PushSubscription{}, errPushCheck
				}
				record := sub
				if mode == "changed" {
					record.auth = "changed"
				}
				return record, nil
			}
			send := func(ctx context.Context, target b31PushSubscription, m pushCheckMessage, host string) error {
				return sender.deliver(ctx, target, m, pushCheckHTTP(func(r *http.Request) (*http.Response, error) {
					calls++
					body, err := io.ReadAll(r.Body)
					if err != nil || r.URL.Host != host || r.Header.Get("TTL") != "0" || r.Header.Get("Authorization") == "" ||
						r.Header.Get("Content-Encoding") != "aes128gcm" || len(body) == 0 || bytes.Contains(body, []byte(m.Receipt)) {
						t.Fatal("expected encrypted provider request")
					}
					code := 201
					switch mode {
					case "cancel":
						cancel()
					case "redirect":
						code = 307
					case "rejected":
						code = 410
					case "wrong":
						lines <- b31NewID()
					default:
						lines <- m.Receipt
					}
					return &http.Response{StatusCode: code, Body: http.NoBody}, nil
				}))
			}
			err = req.verify(ctx, public, read, send, lines, &output)
			if (err == nil) != (mode == "ok") || strings.Contains(output.String(), "confirmed") != (mode == "ok") {
				t.Fatal("wrong receipt outcome")
			}
			if calls > 1 || (calls == 0) != (mode == "denied" || mode == "changed") || (mode == "ok" && reads != 2) {
				t.Fatal("wrong send or recheck count")
			}
			for _, secret := range []string{ticket, private, req.message.Receipt, sub.Endpoint, key, sub.auth} {
				if strings.Contains(output.String(), secret) {
					t.Fatal("sensitive output")
				}
			}
		})
	}
}
