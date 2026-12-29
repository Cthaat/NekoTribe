package server

import (
	"bytes"
	"context"
	"encoding/json"
	"errors"
	"log/slog"
	"net/http/httptest"
	"os"
	"strconv"
	"strings"
	"testing"
)

type ratePolicyVector struct {
	ID    string
	Input struct {
		Request, Redis string
		Enabled        bool
		TTLMS          *int64
	}
	Expect struct {
		Tier                            string
		Status, Code, RetryAfterSeconds int
		Dispatch                        *bool
		BodyBytes                       *int
	}
}

func TestRateLimitPolicyVectors(t *testing.T) {
	data, err := os.ReadFile("../../contracts/requirements/rate-limit-policy-v1.json")
	if err != nil {
		t.Fatal(err)
	}
	var policy struct {
		ID, Scope string
		Revision  int
		Tiers     map[string]struct {
			Limit, WindowSeconds int64
			RedisUnavailable     string
		}
		Window struct {
			KeyPrefix string
			Headers   []string
		}
		Cases []ratePolicyVector
	}
	if json.Unmarshal(data, &policy) != nil || policy.ID != "rate-limit-policy-v1" || policy.Revision != 1 || len(policy.Cases) != 25 || len(policy.Tiers) != 5 {
		t.Fatal("invalid rate-limit policy fixture")
	}
	seen := make(map[string]bool)
	for _, tc := range policy.Cases {
		if tc.ID == "" || seen[tc.ID] {
			t.Fatal("missing or repeated case ID")
		}
		seen[tc.ID] = true
		t.Run(tc.ID, func(t *testing.T) {
			in, want := tc.Input, tc.Expect
			method, url, ok := strings.Cut(in.Request, " ")
			if !ok || !strings.HasPrefix(url, policy.Scope) {
				t.Fatal("invalid request vector")
			}
			r := httptest.NewRequest(method, url, nil)
			r.RemoteAddr = "[::ffff:192.0.2.10]:1234"
			r.Header.Set("X-Forwarded-For", "198.51.100.1")
			p, ok := policy.Tiers[want.Tier]
			if !ok {
				t.Fatal("unknown tier")
			}
			tier := admissionTier{want.Tier, p.Limit, p.WindowSeconds}
			store := &admissionStub{}
			config := RefreshConfig{Admission: store}
			if in.Enabled {
				config.channelDigestEnabled, config.postSummaryEnabled, config.LocalStorage.mediaDraft = true, true, true
				config.aiTranslation = &aiTranslationConfig{}
			}
			switch in.Redis {
			case "missing":
				// cmd/server installs the limiter. Its Redis client is missing.
				config.Admission = &RedisOTPSendLimiter{}
			case "disconnected":
				store.err = context.DeadlineExceeded
			case "command-error":
				store.err = errors.New("secret command error")
			case "invalid-reply":
				store.result, store.err = parseAdmissionReply([]interface{}{int64(1), tier.limit, tier.seconds * 1000}, tier)
			case "":
				reply := []interface{}{int64(1), tier.limit - 1, tier.seconds * 1000}
				if in.TTLMS != nil {
					reply = []interface{}{int64(0), int64(0), *in.TTLMS}
				}
				store.result, store.err = parseAdmissionReply(reply, tier)
			default:
				t.Fatal("unknown failure mode")
			}
			var warnings bytes.Buffer
			metrics := newTelemetry("")
			metrics.logger = slog.New(traceLogHandler{slog.NewJSONHandler(&warnings, nil)})
			w := httptest.NewRecorder()
			r = withRequestTrace(w, r)
			r = r.WithContext(context.WithValue(r.Context(), requestTelemetryKey{}, requestTelemetry{"secret-request", metrics}))
			before := admissionRedisFailures[tier.name].Load()
			dispatch := !rejectAtAdmission(w, r, config, strings.TrimPrefix(r.URL.EscapedPath(), policy.Scope))
			wantDispatch := want.Status == 0
			if want.Dispatch != nil {
				wantDispatch = *want.Dispatch
			}
			if dispatch != wantDispatch {
				t.Errorf("dispatch=%v want %v", dispatch, wantDispatch)
			}
			if in.Redis != "missing" && (store.calls != 1 || store.tier != tier || store.key != policy.Window.KeyPrefix+":"+tier.name+":192.0.2.10") {
				t.Errorf("incorrect admission key, tier or quota: %s %+v", store.key, store.tier)
			}
			if want.Status == 0 {
				if w.Code != 200 || w.Body.Len() != 0 {
					t.Fatal("unexpected middleware response")
				}
			} else if want.BodyBytes != nil {
				if w.Code != want.Status || w.Body.Len() != *want.BodyBytes {
					t.Fatal("incorrect HEAD response")
				}
			} else {
				requireAdmissionError(t, w, want.Status, want.Code)
			}
			retry := ""
			if want.RetryAfterSeconds != 0 {
				retry = strconv.Itoa(want.RetryAfterSeconds)
			}
			if w.Header().Get("Retry-After") != retry {
				t.Errorf("Retry-After=%q want %q", w.Header().Get("Retry-After"), retry)
			}
			if in.Redis != "" {
				for _, h := range policy.Window.Headers {
					if w.Header().Values(h) != nil {
						t.Errorf("unexpected %s", h)
					}
				}
				var warning map[string]json.RawMessage
				if json.Unmarshal(warnings.Bytes(), &warning) != nil || len(warning) != 7 || string(warning["level"]) != `"WARN"` ||
					string(warning["event"]) != `"redis:unavailable"` || string(warning["tier"]) != strconv.Quote(tier.name) ||
					string(warning["action"]) != strconv.Quote(p.RedisUnavailable) || string(warning["count"]) != strconv.FormatUint(before+1, 10) {
					t.Fatal("missing or unsafe Redis failure warning")
				}
				return
			}
			left, reset := tier.limit-1, strconv.FormatInt(tier.seconds, 10)
			if in.TTLMS != nil {
				left, reset = 0, retry
			}
			if warnings.Len() != 0 || w.Header().Get("RateLimit-Limit") != strconv.FormatInt(tier.limit, 10) ||
				w.Header().Get("RateLimit-Remaining") != strconv.FormatInt(left, 10) || w.Header().Get("RateLimit-Reset") != reset {
				t.Errorf("incorrect counter response %v", w.Header())
			}
		})
	}
}

func TestRateLimitInvalidReply(t *testing.T) {
	for _, reply := range [][]interface{}{
		{int64(0), int64(1), int64(200)},
		{int64(1), int64(0), int64(60001)},
		{"1", int64(1), int64(1)},
		{int64(1), int64(0)},
	} {
		if _, err := parseAdmissionReply(reply, aiAdmissionTier); err == nil {
			t.Errorf("accepted invalid reply %v", reply)
		}
	}
}
