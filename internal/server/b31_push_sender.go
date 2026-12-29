package server

import (
	"context"
	"crypto/ecdh"
	"encoding/base64"
	"encoding/json"
	"errors"
	"net"
	"net/http"
	"net/url"
	"regexp"
	"strings"
	"time"

	webpush "github.com/SherClockHolmes/webpush-go"
)

var (
	errPushCheck = errors.New("push check unavailable")
	pushPath     = regexp.MustCompile(`^[A-Za-z0-9_:-]+$`)
)

// Limit this operator-only check to known provider routes. Never follow a
// redirect or use a proxy from the environment for bearer capability URLs.
func checkPushHost(endpoint string) (string, error) {
	u, err := url.Parse(endpoint)
	if err != nil || u.Scheme != "https" || u.User != nil || len(endpoint) > b31MaxPushEndpointBytes ||
		endpoint != "https://"+u.Host+u.Path || strings.ContainsAny(endpoint, "?#%") {
		return "", errPushCheck
	}
	var prefix string
	switch u.Host {
	case "fcm.googleapis.com":
		prefix = "/fcm/send/"
	case "updates.push.services.mozilla.com":
		prefix = "/wpush/v2/"
	case "web.push.apple.com":
		prefix = "/"
	default:
		return "", errPushCheck
	}
	token, ok := strings.CutPrefix(u.Path, prefix)
	if !ok || !pushPath.MatchString(token) {
		return "", errPushCheck
	}
	return u.Host, nil
}

func checkPushClient(host string) *http.Client {
	return &http.Client{
		Timeout:       12 * time.Second,
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
		Transport: &http.Transport{
			DisableKeepAlives: true,
			DialContext: func(ctx context.Context, network, address string) (net.Conn, error) {
				if address != net.JoinHostPort(host, "443") {
					return nil, errPushCheck
				}
				resolver := linkPreviewService{lookup: net.DefaultResolver.LookupNetIP}
				ip, err := resolver.publicIP(ctx, host)
				if err != nil || !ip.IsValid() {
					return nil, errPushCheck
				}
				return (&net.Dialer{}).DialContext(ctx, network, net.JoinHostPort(ip.String(), "443"))
			},
		},
	}
}

type pushCheckSender struct {
	publicKey, privateKey, contact string
}

func (s pushCheckSender) valid() bool {
	key, err := base64.RawURLEncoding.DecodeString(s.privateKey)
	if err != nil {
		return false
	}
	private, err := ecdh.P256().NewPrivateKey(key)
	contact, parseErr := url.Parse(s.contact)
	return err == nil && parseErr == nil && contact.Scheme == "https" && contact.Hostname() != "" &&
		contact.User == nil && !strings.ContainsAny(s.contact, "?#") &&
		base64.RawURLEncoding.EncodeToString(private.PublicKey().Bytes()) == s.publicKey
}

type pushCheckMessage struct {
	Kind     string `json:"kind"`
	Client   string `json:"client"`
	Nonce    string `json:"nonce"`
	Receipt  string `json:"receipt"`
	Deadline int64  `json:"deadline"`
}

func (s pushCheckSender) deliver(ctx context.Context, sub b31PushSubscription, msg pushCheckMessage, client webpush.HTTPClient) error {
	body, err := json.Marshal(msg)
	if err != nil {
		return errPushCheck
	}
	resp, err := webpush.SendNotificationWithContext(ctx, body, &webpush.Subscription{
		Endpoint: sub.Endpoint,
		Keys:     webpush.Keys{P256dh: sub.p256dh, Auth: sub.auth},
	}, &webpush.Options{
		HTTPClient:      client,
		Subscriber:      s.contact,
		VAPIDPublicKey:  s.publicKey,
		VAPIDPrivateKey: s.privateKey,
		VapidExpiration: time.Now().Add(5 * time.Minute),
		TTL:             0,
	})
	if resp != nil {
		defer resp.Body.Close()
	}
	if err != nil || resp == nil || resp.StatusCode < 200 || resp.StatusCode >= 300 {
		return errPushCheck
	}
	return nil
}
