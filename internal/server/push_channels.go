package server

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"net/http"
	"regexp"
	"strconv"
	"time"

	webpush "github.com/SherClockHolmes/webpush-go"
)

// PushChannels accepts short-lived provider tokens supplied by the operator.
// Neither the provider host nor the landing path is subscription-configurable.
type PushChannels struct {
	VAPIDPublicKey, VAPIDPrivateKey, VAPIDContact string
	FCMProject, FCMAccessToken                    string
	APNsTopic, APNsProviderToken                  string

	// Tests replace the dialer with an httptest listener after host validation.
	configureTransport func(*http.Transport)
}

type pushAlert struct {
	Title string `json:"title"`
	Body  string `json:"body"`
}

type pushPayload struct {
	pushAlert
	Path string `json:"path"`
}

type fcmMessage struct {
	Token        string            `json:"token"`
	Notification pushAlert         `json:"notification"`
	Data         map[string]string `json:"data"`
	Android      map[string]string `json:"android"`
}

type apnsPayload struct {
	APS  map[string]pushAlert `json:"aps"`
	Path string               `json:"path"`
}

// No notification text, actor, resource, metadata or user-supplied URL is
// accepted here. The landing page resolves the current signed-in account.
func genericPush() pushPayload {
	return pushPayload{pushAlert{"NekoTribe", "你有新通知"}, "/"}
}

var (
	pushProject   = regexp.MustCompile(`^[a-zA-Z0-9_-]{1,128}$`)
	pushAPNsToken = regexp.MustCompile(`^[a-fA-F0-9]{64}$`)
)

func (c PushChannels) client(host string, h2Only bool) *http.Client {
	client := checkPushClient(host)
	tr := client.Transport.(*http.Transport)
	if h2Only {
		tr.Protocols = new(http.Protocols)
		tr.Protocols.SetHTTP2(true)
	}
	if c.configureTransport != nil {
		c.configureTransport(tr)
	}
	return client
}

type pushOutcome string

const (
	pushAccepted     pushOutcome = "sent"
	pushGone         pushOutcome = "gone"
	pushRetry        pushOutcome = "transient"
	pushRejected     pushOutcome = "rejected"
	pushInvalid      pushOutcome = "invalid_target"
	pushUnconfigured pushOutcome = "unconfigured"
)

func pushResponse(resp *http.Response, err error) pushOutcome {
	if resp != nil {
		defer resp.Body.Close()
	}
	if errors.Is(err, errPushCheck) || errors.Is(err, errLinkPreviewBlocked) {
		return pushInvalid
	}
	if err != nil || resp == nil {
		return pushRetry
	}
	switch code := resp.StatusCode; {
	case code >= 200 && code < 300:
		return pushAccepted
	case code == http.StatusNotFound || code == http.StatusGone:
		return pushGone
	case code == http.StatusTooManyRequests || code == http.StatusRequestTimeout || code >= 500 && code < 600:
		return pushRetry
	default:
		return pushRejected
	}
}

func (c PushChannels) send(ctx context.Context, target PushDeliveryTarget, expires time.Time) pushOutcome {
	msg := genericPush()
	ttl := max(0, int(time.Until(expires)/time.Second))
	switch target.Platform {
	case "web_push":
		sender := pushCheckSender{publicKey: c.VAPIDPublicKey, privateKey: c.VAPIDPrivateKey, contact: c.VAPIDContact}
		if !sender.valid() {
			return pushUnconfigured
		}
		host, err := checkPushHost(target.Endpoint)
		if err != nil {
			return pushInvalid
		}
		key, auth, err := validatePushKeysGo(map[string]interface{}{"p256dh": target.P256dh, "auth": target.Auth})
		if err != nil {
			return pushInvalid
		}
		body, err := json.Marshal(msg)
		if err != nil {
			return pushRejected
		}
		// R9's probe envelope and error mapping are specific to browser receipts.
		// Keep its crypto and VAPID settings but retain the HTTP status here.
		return pushResponse(webpush.SendNotificationWithContext(ctx, body, &webpush.Subscription{
			Endpoint: target.Endpoint, Keys: webpush.Keys{P256dh: key, Auth: auth},
		}, &webpush.Options{
			HTTPClient: c.client(host, false), Subscriber: sender.contact, VAPIDPublicKey: sender.publicKey,
			VAPIDPrivateKey: sender.privateKey, VapidExpiration: time.Now().Add(5 * time.Minute), TTL: ttl,
		}))
	case "fcm":
		if !pushProject.MatchString(c.FCMProject) || c.FCMAccessToken == "" {
			return pushUnconfigured
		}
		if !pushPath.MatchString(target.DeviceToken) || len(target.DeviceToken) > 4096 {
			return pushInvalid
		}
		body, err := json.Marshal(map[string]fcmMessage{"message": {
			Token: target.DeviceToken, Notification: msg.pushAlert,
			Data:    map[string]string{"path": msg.Path},
			Android: map[string]string{"ttl": strconv.Itoa(ttl) + "s"},
		}})
		if err != nil {
			return pushRejected
		}
		return c.post(ctx, "fcm.googleapis.com", "/v1/projects/"+c.FCMProject+"/messages:send",
			map[string]string{"Authorization": "Bearer " + c.FCMAccessToken}, body, false)
	case "apns":
		if c.APNsTopic == "" || c.APNsProviderToken == "" {
			return pushUnconfigured
		}
		if !pushAPNsToken.MatchString(target.DeviceToken) {
			return pushInvalid
		}
		body, err := json.Marshal(apnsPayload{APS: map[string]pushAlert{"alert": msg.pushAlert}, Path: msg.Path})
		if err != nil {
			return pushRejected
		}
		return c.post(ctx, "api.push.apple.com", "/3/device/"+target.DeviceToken,
			map[string]string{"Authorization": "bearer " + c.APNsProviderToken, "apns-topic": c.APNsTopic,
				"apns-push-type": "alert", "apns-expiration": strconv.FormatInt(expires.Unix(), 10)}, body, true)
	default:
		return pushInvalid
	}
}

func (c PushChannels) post(ctx context.Context, host, path string, headers map[string]string, body []byte, h2Only bool) pushOutcome {
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, "https://"+host+path, bytes.NewReader(body))
	if err != nil {
		return pushInvalid
	}
	req.Header.Set("Content-Type", "application/json")
	for name, value := range headers {
		req.Header.Set(name, value)
	}
	return pushResponse(c.client(host, h2Only).Do(req))
}
