package server

import (
	"context"
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/url"
	"regexp"
	"strconv"
	"strings"
	"time"
)

// SMSProvider takes a single E.164 destination and a six-digit code. Callers
// must never log the arguments or forward provider diagnostics to clients.
type SMSProvider interface {
	SendOTP(context.Context, string, string) error
}

var (
	errSMSUnavailable = errors.New("SMS delivery unavailable")
	errSMSThrottled   = errors.New("SMS delivery throttled")
	smsCN             = regexp.MustCompile(`^1[3-9][0-9]{9}$`)
	smsInternational  = regexp.MustCompile(`^\+[1-9][0-9]{7,14}$`)
	smsDigits         = regexp.MustCompile(`^[0-9]{6}$`)
	twilioAccount     = regexp.MustCompile(`^AC[0-9a-fA-F]{32}$`)
)

func smsDestination(account string) string {
	if smsCN.MatchString(account) {
		return "+86" + account
	}
	if smsInternational.MatchString(account) && (!strings.HasPrefix(account, "+86") || smsCN.MatchString(account[3:])) {
		return account
	}
	return ""
}

func maskSMSPhone(phone string) string {
	phone = smsDestination(phone)
	if phone == "" {
		return "****"
	}
	if local, ok := strings.CutPrefix(phone, "+86"); ok {
		return local[:3] + "****" + local[7:]
	}
	return "****" + phone[len(phone)-4:]
}

// ReserveOTP already enforces the per-destination 60s cooldown and 5/hour.
// Charge the shared 24-hour window only after those checks succeeded.
func reserveSMSDay(ctx context.Context, store admissionStore, phone string) (int64, error) {
	if store == nil {
		return 0, errOTPSendLimit
	}
	key := "neko:auth:sms-day:v1:" + bytesDigest([]byte(phone))
	r, err := store.admit(ctx, key, admissionTier{name: "sms-day", limit: 10, seconds: 86400})
	if err != nil || r.ttlMS < 0 || r.ttlMS > 86400000 {
		return 0, errOTPSendLimit
	}
	if !r.admitted {
		return max(1, (r.ttlMS+999)/1000), nil
	}
	return 0, nil
}

type mockSMSProvider struct{}

func (mockSMSProvider) SendOTP(ctx context.Context, _, _ string) error { return ctx.Err() }

type smsHTTPProvider struct {
	name, id, secret, sign, template, appID, region, from string
	client                                                *http.Client
}

func (smsHTTPProvider) String() string     { return "SMSProvider [redacted]" }
func (p smsHTTPProvider) GoString() string { return p.String() }

// A nil provider with no error denotes the legacy disabled route. Endpoints
// are fixed and redirects are forbidden, including for signed requests.
func NewSMSProvider(lookup func(string) (string, bool)) (SMSProvider, error) {
	get := func(k string) string { v, _ := lookup("NEKO_SMS_" + k); return strings.TrimSpace(v) }
	p := &smsHTTPProvider{name: strings.ToLower(get("PROVIDER")), client: &http.Client{
		Timeout:       5 * time.Second,
		CheckRedirect: func(*http.Request, []*http.Request) error { return http.ErrUseLastResponse },
	}}
	switch p.name {
	case "", "disabled":
		return nil, nil
	case "mock":
		return mockSMSProvider{}, nil
	case "aliyun":
		p.id, p.secret = get("ALIYUN_ACCESS_KEY_ID"), get("ALIYUN_ACCESS_KEY_SECRET")
		p.sign, p.template = get("ALIYUN_SIGN_NAME"), get("ALIYUN_TEMPLATE_CODE")
	case "tencent":
		p.id, p.secret = get("TENCENT_SECRET_ID"), get("TENCENT_SECRET_KEY")
		p.sign, p.template = get("TENCENT_SIGN_NAME"), get("TENCENT_TEMPLATE_ID")
		p.appID, p.region = get("TENCENT_SDK_APP_ID"), get("TENCENT_REGION")
		if p.region == "" {
			p.region = "ap-guangzhou"
		}
		if p.appID == "" {
			return nil, errSMSUnavailable
		}
	case "twilio":
		p.id, p.secret, p.from = get("TWILIO_ACCOUNT_SID"), get("TWILIO_AUTH_TOKEN"), get("TWILIO_FROM")
		if !twilioAccount.MatchString(p.id) || p.from == "" {
			return nil, errSMSUnavailable
		}
	default:
		return nil, errSMSUnavailable
	}
	if p.id == "" || p.secret == "" || (p.name != "twilio" && (p.sign == "" || p.template == "")) {
		return nil, errSMSUnavailable
	}
	return p, nil
}

func smsMAC(key []byte, text string) []byte {
	m := hmac.New(sha256.New, key)
	_, _ = io.WriteString(m, text)
	return m.Sum(nil)
}

func (p *smsHTTPProvider) aliyunRequest(ctx context.Context, phone, code string, now time.Time, nonce string) (*http.Request, error) {
	const signed = "host;x-acs-action;x-acs-content-sha256;x-acs-date;x-acs-signature-nonce;x-acs-version"
	params := url.Values{"PhoneNumbers": {strings.TrimPrefix(phone, "+")}, "SignName": {p.sign}, "TemplateCode": {p.template}, "TemplateParam": {`{"code":"` + code + `"}`}}
	query := strings.ReplaceAll(params.Encode(), "+", "%20")
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, "https://dysmsapi.aliyuncs.com/?"+query, nil)
	if err != nil {
		return nil, errSMSUnavailable
	}
	digest := bytesDigest(nil)
	req.Header.Set("X-Acs-Action", "SendSms")
	req.Header.Set("X-Acs-Content-Sha256", digest)
	req.Header.Set("X-Acs-Date", now.UTC().Format(time.RFC3339))
	req.Header.Set("X-Acs-Signature-Nonce", nonce)
	req.Header.Set("X-Acs-Version", "2017-05-25")
	headers := "host:" + req.URL.Host + "\n"
	for _, k := range strings.Split(signed, ";")[1:] {
		headers += k + ":" + req.Header.Get(k) + "\n"
	}
	canonical := "POST\n/\n" + query + "\n" + headers + "\n" + signed + "\n" + digest
	signature := smsMAC([]byte(p.secret), "ACS3-HMAC-SHA256\n"+bytesDigest([]byte(canonical)))
	req.Header.Set("Authorization", fmt.Sprintf("ACS3-HMAC-SHA256 Credential=%s,SignedHeaders=%s,Signature=%x", p.id, signed, signature))
	return req, nil
}

func (p *smsHTTPProvider) tencentRequest(ctx context.Context, phone, code string, now time.Time) (*http.Request, error) {
	const contentType = "application/json; charset=utf-8"
	const signed = "content-type;host;x-tc-action"
	body, err := json.Marshal(struct {
		PhoneNumberSet                    []string
		SmsSdkAppId, SignName, TemplateId string
		TemplateParamSet                  []string
	}{[]string{phone}, p.appID, p.sign, p.template, []string{code}})
	if err != nil {
		return nil, errSMSUnavailable
	}
	req, err := http.NewRequestWithContext(ctx, http.MethodPost, "https://sms.tencentcloudapi.com/", strings.NewReader(string(body)))
	if err != nil {
		return nil, errSMSUnavailable
	}
	stamp := strconv.FormatInt(now.Unix(), 10)
	date := now.UTC().Format("2006-01-02")
	scope := date + "/sms/tc3_request"
	headers := "content-type:" + contentType + "\nhost:" + req.URL.Host + "\nx-tc-action:sendsms\n"
	canonical := "POST\n/\n\n" + headers + "\n" + signed + "\n" + bytesDigest(body)
	toSign := "TC3-HMAC-SHA256\n" + stamp + "\n" + scope + "\n" + bytesDigest([]byte(canonical))
	key := smsMAC(smsMAC(smsMAC([]byte("TC3"+p.secret), date), "sms"), "tc3_request")
	req.Header.Set("Content-Type", contentType)
	req.Header.Set("X-TC-Action", "SendSms")
	req.Header.Set("X-TC-Version", "2021-01-11")
	req.Header.Set("X-TC-Region", p.region)
	req.Header.Set("X-TC-Timestamp", stamp)
	req.Header.Set("Authorization", "TC3-HMAC-SHA256 Credential="+p.id+"/"+scope+", SignedHeaders="+signed+", Signature="+hex.EncodeToString(smsMAC(key, toSign)))
	return req, nil
}

func (p *smsHTTPProvider) request(ctx context.Context, phone, code string) (*http.Request, error) {
	switch p.name {
	case "aliyun":
		nonce, err := randomUUID()
		if err != nil {
			return nil, errSMSUnavailable
		}
		return p.aliyunRequest(ctx, phone, code, time.Now(), nonce)
	case "tencent":
		return p.tencentRequest(ctx, phone, code, time.Now())
	case "twilio":
		form := url.Values{"From": {p.from}, "To": {phone}, "Body": {"Your NekoTribe verification code is " + code + ". It expires in 5 minutes."}}
		req, err := http.NewRequestWithContext(ctx, http.MethodPost, "https://api.twilio.com/2010-04-01/Accounts/"+p.id+"/Messages.json", strings.NewReader(form.Encode()))
		if err != nil {
			return nil, errSMSUnavailable
		}
		req.Header.Set("Content-Type", "application/x-www-form-urlencoded")
		req.SetBasicAuth(p.id, p.secret)
		return req, nil
	}
	return nil, errSMSUnavailable
}

func (p *smsHTTPProvider) SendOTP(ctx context.Context, phone, code string) error {
	if phone == "" || smsDestination(phone) != phone || !smsDigits.MatchString(code) {
		return errSMSUnavailable
	}
	req, err := p.request(ctx, phone, code)
	if err != nil {
		return errSMSUnavailable
	}
	res, err := p.client.Do(req)
	if err != nil {
		return errSMSUnavailable
	}
	defer res.Body.Close()
	if res.StatusCode == http.StatusTooManyRequests {
		return errSMSThrottled
	}
	if res.StatusCode < 200 || res.StatusCode >= 300 {
		return errSMSUnavailable
	}
	raw, err := io.ReadAll(io.LimitReader(res.Body, 65537))
	if err != nil || len(raw) > 65536 {
		return errSMSUnavailable
	}
	return smsReceipt(p.name, raw)
}

func smsReceipt(provider string, raw []byte) error {
	switch provider {
	case "aliyun":
		var receipt struct{ Code string }
		if json.Unmarshal(raw, &receipt) == nil {
			switch receipt.Code {
			case "OK":
				return nil
			case "isv.BUSINESS_LIMIT_CONTROL", "Throttling":
				return errSMSThrottled
			}
		}
	case "tencent":
		type status struct{ Code string }
		var receipt struct {
			Response struct {
				Error         *status
				SendStatusSet []status
			}
		}
		if json.Unmarshal(raw, &receipt) != nil {
			return errSMSUnavailable
		}
		r := receipt.Response
		if r.Error != nil {
			if strings.HasPrefix(r.Error.Code, "RequestLimitExceeded") {
				return errSMSThrottled
			}
		} else if len(r.SendStatusSet) == 1 {
			switch r.SendStatusSet[0].Code {
			case "Ok":
				return nil
			case "LimitExceeded.PhoneNumberThirtySecondLimit", "LimitExceeded.PhoneNumberOneHourLimit", "LimitExceeded.PhoneNumberDailyLimit":
				return errSMSThrottled
			}
		}
	case "twilio":
		var receipt struct{ SID, Status string }
		if json.Unmarshal(raw, &receipt) == nil && receipt.SID != "" {
			switch receipt.Status {
			case "accepted", "queued", "sending", "sent", "delivered":
				return nil
			}
		}
	}
	return errSMSUnavailable
}
