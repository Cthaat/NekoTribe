package server

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"log"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strconv"
	"strings"
	"testing"
	"time"
)

const smsTestPhone = "+8613800005678"
const smsTestCode = "091827"

// Build an all-zero, non-account fixture for the SID format check.
var smsTestSID = fmt.Sprintf("AC%032d", 0)

type smsCooldown struct{ last string }

func (c *smsCooldown) ReserveOTP(_ context.Context, key string) (int64, error) {
	if c.last == key {
		return 60, nil
	}
	c.last = key
	return 0, nil
}

func TestSMSCreationAndLimits(t *testing.T) {
	limiter := &smsCooldown{}
	day := &admissionStub{result: admissionResult{admitted: true, ttlMS: 86400000}}
	repo := &createOTPFixture{memorySessions: store()}
	cfg := RefreshConfig{clock: time.Now, OTPSendLimiter: limiter, Admission: day}
	send := func(phone string) *httptest.ResponseRecorder {
		req := httptest.NewRequest("POST", "/api/v2/auth/otp", strings.NewReader(fmt.Sprintf(`{"channel":"sms","account":%q,"type":"register"}`, phone)))
		w := httptest.NewRecorder()
		createOTP(w, req, repo, cfg)
		return w
	}
	for _, name := range []string{"", "disabled"} {
		t.Setenv("NEKO_SMS_PROVIDER", name)
		if w := send("bad"); w.Code != 501 || !strings.Contains(w.Body.String(), "50101") || limiter.last != "" || repo.inserts != 0 {
			t.Fatal("disabled route changed")
		}
	}
	t.Setenv("NEKO_SMS_PROVIDER", "invalid")
	if w := send(smsTestPhone); w.Code != 503 || repo.inserts != 0 {
		t.Fatal("invalid provider did not fail closed")
	}
	t.Setenv("NEKO_SMS_PROVIDER", "mock")
	for _, bad := range []string{"12345", "test@example.com", smsTestPhone + ",12345", "+8612345678"} {
		if send(bad).Code != 400 || limiter.last != "" {
			t.Fatal("accepted invalid destination")
		}
	}
	if w := send("13800005678"); w.Code != 200 || repo.inserts != 1 || repo.event.Account != "13800005678" || repo.event.Channel != "sms" ||
		!strings.HasPrefix(repo.event.Hash, "$2") || !strings.Contains(w.Body.String(), repo.event.ID) || strings.Contains(w.Body.String(), repo.event.Hash) {
		t.Fatal("mock SMS creation failed")
	}
	if w := send(smsTestPhone); w.Code != 429 || w.Header().Get("Retry-After") != "60" || repo.inserts != 1 || day.calls != 1 {
		t.Fatal("alternate phone representation bypassed cooldown")
	}
	if day.tier.limit != 10 || day.tier.seconds != 86400 || strings.Contains(day.key, "13800005678") {
		t.Fatal("incorrect daily key or quota")
	}
	limiter.last = ""
	day.result = admissionResult{ttlMS: 3600001}
	if w := send(smsTestPhone); w.Code != 429 || w.Header().Get("Retry-After") != "3601" || repo.inserts != 1 {
		t.Fatal("daily quota not enforced")
	}
	limiter.last = ""
	day.err = errors.New("private limiter detail")
	if w := send(smsTestPhone); w.Code != 503 || repo.inserts != 1 {
		t.Fatal("missing quota authority must fail closed")
	}
}

func smsLookup(name string, credentials bool) func(string) (string, bool) {
	settings := map[string]string{"NEKO_SMS_PROVIDER": name}
	if credentials {
		for k, v := range map[string]string{
			"ALIYUN_ACCESS_KEY_ID": "key", "ALIYUN_ACCESS_KEY_SECRET": "private", "ALIYUN_SIGN_NAME": "Test Sender", "ALIYUN_TEMPLATE_CODE": "SMS_123",
			"TENCENT_SECRET_ID": "key", "TENCENT_SECRET_KEY": "private", "TENCENT_SIGN_NAME": "Test Sender", "TENCENT_TEMPLATE_ID": "123", "TENCENT_SDK_APP_ID": "1400000000",
			"TWILIO_ACCOUNT_SID": smsTestSID, "TWILIO_AUTH_TOKEN": "private", "TWILIO_FROM": "+12025550101",
		} {
			settings["NEKO_SMS_"+k] = v
		}
	}
	return func(k string) (string, bool) { v, ok := settings[k]; return v, ok }
}

// Preserve the signed host and route the complete request only to the local stub.
type smsLoopback struct{ target *url.URL }

func (s smsLoopback) RoundTrip(r *http.Request) (*http.Response, error) {
	local := r.Clone(r.Context())
	local.Host = r.URL.Host
	local.URL.Scheme, local.URL.Host = s.target.Scheme, s.target.Host
	return http.DefaultTransport.RoundTrip(local)
}

func verifySMSRequest(t *testing.T, name string, r *http.Request) {
	t.Helper()
	if r.Method != "POST" {
		t.Error("not a POST")
	}
	switch name {
	case "aliyun":
		q := r.URL.Query()
		if r.Host != "dysmsapi.aliyuncs.com" || q.Get("PhoneNumbers") != smsTestPhone[1:] || q.Get("TemplateCode") != "SMS_123" ||
			q.Get("SignName") != "Test Sender" || q.Get("TemplateParam") != `{"code":"091827"}` || !strings.Contains(r.URL.RawQuery, "Test%20Sender") {
			t.Error("invalid Aliyun SMS request")
		}
		nonce, date := r.Header.Get("X-Acs-Signature-Nonce"), r.Header.Get("X-Acs-Date")
		if _, err := time.Parse(time.RFC3339, date); err != nil || nonce == "" || r.Header.Get("X-Acs-Action") != "SendSms" || r.Header.Get("X-Acs-Version") != "2017-05-25" || r.Header.Get("X-Acs-Content-Sha256") != bytesDigest(nil) {
			t.Error("missing Aliyun headers")
		}
		const signed = "host;x-acs-action;x-acs-content-sha256;x-acs-date;x-acs-signature-nonce;x-acs-version"
		canonical := fmt.Sprintf("POST\n/\n%s\nhost:dysmsapi.aliyuncs.com\nx-acs-action:SendSms\nx-acs-content-sha256:%s\nx-acs-date:%s\nx-acs-signature-nonce:%s\nx-acs-version:2017-05-25\n\n%s\n%s", r.URL.RawQuery, bytesDigest(nil), date, nonce, signed, bytesDigest(nil))
		expected := fmt.Sprintf("ACS3-HMAC-SHA256 Credential=key,SignedHeaders=%s,Signature=%x", signed, s3HMAC([]byte("private"), "ACS3-HMAC-SHA256\n"+bytesDigest([]byte(canonical))))
		if r.Header.Get("Authorization") != expected {
			t.Error("invalid ACS3 signature")
		}
	case "tencent":
		raw, _ := io.ReadAll(r.Body)
		var body struct {
			SmsSdkAppId, SignName, TemplateId string
			PhoneNumberSet, TemplateParamSet  []string
		}
		if r.Host != "sms.tencentcloudapi.com" || r.Header.Get("X-TC-Region") != "ap-guangzhou" || r.Header.Get("X-TC-Version") != "2021-01-11" || r.Header.Get("X-TC-Action") != "SendSms" ||
			json.Unmarshal(raw, &body) != nil || body.SmsSdkAppId != "1400000000" || body.TemplateId != "123" || body.SignName != "Test Sender" || strings.Join(body.PhoneNumberSet, ",") != smsTestPhone || strings.Join(body.TemplateParamSet, ",") != smsTestCode {
			t.Error("invalid Tencent SMS request")
		}
		stamp := r.Header.Get("X-TC-Timestamp")
		unix, _ := strconv.ParseInt(stamp, 10, 64)
		date := time.Unix(unix, 0).UTC().Format("2006-01-02")
		scope := date + "/sms/tc3_request"
		canonical := "POST\n/\n\ncontent-type:application/json; charset=utf-8\nhost:sms.tencentcloudapi.com\nx-tc-action:sendsms\n\ncontent-type;host;x-tc-action\n" + bytesDigest(raw)
		key := []byte("TC3private")
		for _, part := range strings.Split(scope, "/") {
			key = s3HMAC(key, part)
		}
		sig := s3HMAC(key, "TC3-HMAC-SHA256\n"+stamp+"\n"+scope+"\n"+bytesDigest([]byte(canonical)))
		if r.Header.Get("Authorization") != fmt.Sprintf("TC3-HMAC-SHA256 Credential=key/%s, SignedHeaders=content-type;host;x-tc-action, Signature=%x", scope, sig) {
			t.Error("invalid TC3 signature")
		}
	case "twilio":
		user, pass, ok := r.BasicAuth()
		if r.Host != "api.twilio.com" || r.URL.Path != "/2010-04-01/Accounts/"+smsTestSID+"/Messages.json" || !ok || user != smsTestSID || pass != "private" || r.FormValue("From") != "+12025550101" || r.FormValue("To") != smsTestPhone || !strings.Contains(r.FormValue("Body"), smsTestCode) {
			t.Error("invalid Twilio SMS request")
		}
	}
}

func TestSMSProvidersLoopback(t *testing.T) {
	for _, tc := range []struct{ name, success, rejected string }{
		{"aliyun", `{"Code":"OK"}`, `{"Code":"InvalidAccessKeyId.NotFound"}`},
		{"tencent", `{"Response":{"SendStatusSet":[{"Code":"Ok"}]}}`, `{"Response":{"SendStatusSet":[{"Code":"FailedOperation"}]}}`},
		{"twilio", `{"sid":"SM1","status":"queued"}`, `{"sid":"SM1","status":"failed"}`},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if _, err := NewSMSProvider(smsLookup(tc.name, false)); err == nil {
				t.Fatal("missing credentials accepted")
			}
			provider, err := NewSMSProvider(smsLookup(tc.name, true))
			if err != nil || strings.Contains(fmt.Sprintf("%#v", provider), "private") {
				t.Fatal("provider construction or redaction")
			}
			for _, response := range []struct {
				status int
				body   string
				want   error
			}{
				{200, tc.success, nil}, {200, tc.rejected, errSMSUnavailable}, {429, "", errSMSThrottled}, {503, smsTestCode + smsTestPhone, errSMSUnavailable}, {200, "{}", errSMSUnavailable},
			} {
				srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
					verifySMSRequest(t, tc.name, r)
					w.WriteHeader(response.status)
					_, _ = io.WriteString(w, response.body)
				}))
				target, _ := url.Parse(srv.URL)
				provider.(*smsHTTPProvider).client.Transport = smsLoopback{target}
				got := provider.SendOTP(t.Context(), smsTestPhone, smsTestCode)
				srv.Close()
				if got != response.want {
					t.Fatalf("incorrect %s response mapping for HTTP %d", tc.name, response.status)
				}
			}
		})
	}
}

type failingSMS struct{}

func (failingSMS) SendOTP(_ context.Context, phone, code string) error {
	return errors.New(phone + code + "private")
}
func TestSMSLogRedaction(t *testing.T) {
	var out bytes.Buffer
	old := log.Writer()
	log.SetOutput(&out)
	defer log.SetOutput(old)
	w := httptest.NewRecorder()
	if sendSMSOTP(t.Context(), w, failingSMS{}, smsTestPhone, smsTestCode) || w.Code != 503 || !strings.Contains(out.String(), "138****5678") {
		t.Fatal("expected masked failure")
	}
	for _, secret := range []string{"13800005678", smsTestCode, "private"} {
		if strings.Contains(out.String()+w.Body.String(), secret) {
			t.Fatal("sensitive provider diagnostic disclosed")
		}
	}
}
