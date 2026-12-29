package server

import (
	"crypto/hmac"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"fmt"
	"os"
	"reflect"
	"strconv"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"
)

const billingFixtureSecret = "sandbox-testing-only-32-bytes-minimum"

type billingFixture struct {
	engine *BillingSandbox
	id     string
	now    time.Time
}

func newBillingFixture(t *testing.T) *billingFixture {
	t.Helper()
	t.Setenv("NEKO_BILLING_SANDBOX_ENABLE", "1")
	t.Setenv("NEKO_BILLING_SANDBOX_WEBHOOK_SECRET", billingFixtureSecret)
	s, err := NewBillingSandbox()
	if err != nil {
		t.Fatal(err)
	}
	f := &billingFixture{engine: s, now: time.UnixMilli(1700000000123)}
	s.now = func() time.Time { return f.now }
	snapshot, err := s.Act(1, "start", "")
	if err != nil || snapshot.Order == nil || snapshot.Order.Status != BillingPendingPayment {
		t.Fatal("missing pending order")
	}
	f.id = snapshot.Order.ID
	return f
}

func billingBody(event, id string, status BillingStatus) []byte {
	return []byte(fmt.Sprintf(`{"webhook_event_id":%q,"order_id":%q,"status":%q}`, event, id, status))
}

func billingSign(raw []byte, ts string) string {
	mac := hmac.New(sha256.New, []byte(billingFixtureSecret))
	fmt.Fprintf(mac, "%s.", ts)
	mac.Write(raw)
	return hex.EncodeToString(mac.Sum(nil))
}

func (f *billingFixture) signed(raw []byte, offset int64) (BillingWebhookResult, error) {
	ts := strconv.FormatInt(f.now.Unix()+offset, 10)
	return f.engine.Webhook(raw, ts, billingSign(raw, ts))
}

func (f *billingFixture) transition(t *testing.T, event string, status BillingStatus) {
	t.Helper()
	if result, err := f.signed(billingBody(event, f.id, status), 0); err != nil || result.Duplicate {
		t.Fatalf("transition to %s failed: %v", status, err)
	}
}

func (f *billingFixture) snapshot(t *testing.T) BillingSnapshot {
	t.Helper()
	view, err := f.engine.Snapshot(1)
	if err != nil {
		t.Fatal(err)
	}
	return view
}

func TestBillingTransitionMatrix(t *testing.T) {
	states := []BillingStatus{BillingPendingPayment, BillingActive, BillingPastDue, BillingCancelAtPeriodEnd, BillingCanceled, BillingExpired}
	allowed := map[BillingStatus][]BillingStatus{
		BillingPendingPayment:    {BillingActive},
		BillingActive:            {BillingPastDue, BillingCancelAtPeriodEnd, BillingCanceled, BillingExpired},
		BillingPastDue:           {BillingCanceled, BillingExpired},
		BillingCancelAtPeriodEnd: {BillingCanceled, BillingExpired},
	}
	for _, from := range states {
		for _, to := range states {
			t.Run(string(from)+"-to-"+string(to), func(t *testing.T) {
				f := newBillingFixture(t)
				if from != BillingPendingPayment {
					f.transition(t, "activate", BillingActive)
					if from != BillingActive {
						f.transition(t, "previous", from)
					}
				}
				before := f.snapshot(t)
				_, err := f.signed(billingBody("next", f.id, to), 0)
				after := f.snapshot(t)
				for _, target := range allowed[from] {
					if target == to {
						if err != nil || after.Order.Status != to {
							t.Fatalf("valid transition failed: %v", err)
						}
						return
					}
				}
				if err != BillingError(409) || !reflect.DeepEqual(before, after) {
					t.Fatal("illegal transition mutated order")
				}
			})
		}
	}
}

func TestBillingWebhookAuthentication(t *testing.T) {
	f := newBillingFixture(t)
	raw := billingBody("valid", f.id, BillingActive)
	ts := strconv.FormatInt(f.now.Unix(), 10)
	sig := billingSign(raw, ts)
	for _, bad := range []struct {
		body                 []byte
		timestamp, signature string
	}{
		{append(raw, ' '), ts, sig}, {raw, "1700000001", sig}, {raw, "0" + ts, billingSign(raw, "0"+ts)},
		{raw, ts, ""}, {raw, ts, sig[2:]}, {raw, ts, strings.ToUpper(sig)}, {raw, ts, strings.Repeat("0", 64)},
		{raw, ts, sig + "\n"}, {raw, "invalid", sig},
	} {
		if _, err := f.engine.Webhook(bad.body, bad.timestamp, bad.signature); err != BillingError(401) {
			t.Fatal("invalid authentication accepted")
		}
	}
	for _, skew := range []int64{-301, 301} {
		if _, err := f.signed(raw, skew); err != BillingError(401) {
			t.Fatal("outside signed time window")
		}
	}
	if f.snapshot(t).Order.Status != BillingPendingPayment {
		t.Fatal("order changed before authentication")
	}
	for _, skew := range []int64{-300, 300} {
		got, err := f.signed(raw, skew)
		if err != nil || got.Duplicate != (skew == 300) {
			t.Fatal("incorrect inclusive timestamp boundary")
		}
	}
	if _, err := f.signed(raw, -301); err != BillingError(401) {
		t.Fatal("replay bypassed signature window")
	}
}

func TestBillingWebhookStrictPayloadAndRedaction(t *testing.T) {
	f := newBillingFixture(t)
	good := string(billingBody("valid", f.id, BillingActive))
	for _, body := range []string{
		"null", "[]", "bad-json", good + "{}", good + "\xff", good[:len(good)-1],
		strings.Replace(good, "valid", "bad event", 1), strings.Replace(good, "valid", strings.Repeat("a", 97), 1),
		strings.Replace(good, "active", "unknown", 1), strings.Replace(good, f.id, "not-an-order", 1),
		strings.Replace(good, `"valid"`, "null", 1), strings.Replace(good, "status", "STATUS", 1),
		strings.Replace(good, "order_id", "webhook_event_id", 1),
		strings.Replace(good, "}", `,"payment_token":"private-card"}`, 1),
		strings.Replace(good, "}", `,"status":"canceled"}`, 1),
	} {
		if _, err := f.signed([]byte(body), 0); err != BillingError(400) || err.Error() != "Sandbox request rejected" {
			t.Fatal("invalid or private payload not safely rejected")
		}
	}
	if _, err := f.signed(make([]byte, BillingMaxWebhookBytes+1), 0); err != BillingError(413) {
		t.Fatal("oversize body accepted")
	}
	padded := good + strings.Repeat(" ", BillingMaxWebhookBytes-len(good))
	if result, err := f.signed([]byte(padded), 0); err != nil || result.Duplicate {
		t.Fatal("valid boundary request rejected")
	}
	snapshot := f.snapshot(t)
	encoded, err := json.Marshal(snapshot)
	if err != nil || strings.Contains(string(encoded), billingFixtureSecret) || strings.Contains(string(encoded), "webhook_event_id") ||
		fmt.Sprintf("%#v", f.engine) != "BillingSandbox(redacted)" {
		t.Fatal("private sandbox state exposed")
	}
}

func TestBillingConcurrentIdempotency(t *testing.T) {
	f := newBillingFixture(t)
	body := billingBody("evt:concurrent", f.id, BillingActive)
	var accepted, duplicates, failures atomic.Int64
	var wg sync.WaitGroup
	for range 64 {
		wg.Go(func() {
			result, err := f.signed(body, 0)
			switch {
			case err != nil:
				failures.Add(1)
			case result.Duplicate:
				duplicates.Add(1)
			default:
				accepted.Add(1)
			}
		})
	}
	wg.Wait()
	view := f.snapshot(t)
	if accepted.Load() != 1 || duplicates.Load() != 63 || failures.Load() != 0 || len(view.Invoices) != 1 ||
		view.Invoices[0].Amount != 0 || view.Invoices[0].Reference != "SB-"+f.id[len(f.id)-8:] {
		t.Fatal("concurrent webhook produced duplicate transitions or invoices")
	}
	if _, err := f.signed(billingBody("evt:concurrent", f.id, BillingCanceled), 0); err != BillingError(409) {
		t.Fatal("conflicting event accepted")
	}
	f.transition(t, "cancel", BillingCanceled)
	next, err := f.engine.Act(1, "start", "")
	if err != nil || next.Order.ID == f.id || len(next.Invoices) != 1 {
		t.Fatal("restart lost history")
	}
	if _, err := f.signed(billingBody("evt:concurrent", next.Order.ID, BillingActive), 0); err != BillingError(409) {
		t.Fatal("event ID reused for another order")
	}
	if got, err := f.signed(body, 0); err != nil || !got.Duplicate || f.snapshot(t).Order.Status != BillingPendingPayment {
		t.Fatal("old delivery applied to replacement order")
	}
	if _, err := f.signed(billingBody("new-id", f.id, BillingActive), 0); err != BillingError(409) {
		t.Fatal("retired order accepted")
	}
}

func TestBillingQuotaAndExpiry(t *testing.T) {
	f := newBillingFixture(t)
	check := func(want string, limit int64) {
		t.Helper()
		view := f.snapshot(t)
		if view.Quota != (BillingQuota{want, limit, 60, true}) || !view.Sandbox || view.Plans["Free"] != 20 || view.Plans["Pro"] != 60 || view.PeriodDays != 30 {
			t.Fatalf("unexpected sandbox quota %+v", view.Quota)
		}
	}
	check("Free", 20)
	if _, err := f.engine.Act(1, "activate", f.id); err != nil {
		t.Fatal(err)
	}
	check("Pro", 60)
	view := f.snapshot(t)
	if *view.Order.PeriodStart != f.now.UnixMilli() || *view.Order.PeriodEnd != f.now.Add(30*24*time.Hour).UnixMilli() {
		t.Fatal("invalid billing period")
	}
	if ResolveBillingQuota(view.Order, f.now.Add(-time.Millisecond)).Plan != "Free" {
		t.Fatal("early Pro access")
	}
	view.Order.Status = BillingExpired
	*view.Order.PeriodEnd = 0
	view.Invoices[0].Amount = 1
	view.Plans["Pro"] = 0
	check("Pro", 60)
	if f.snapshot(t).Invoices[0].Amount != 0 {
		t.Fatal("mutable invoice exposed")
	}
	if _, err := f.engine.Act(1, "cancel", f.id); err != nil {
		t.Fatal(err)
	}
	f.now = f.now.Add(30*24*time.Hour - time.Millisecond)
	check("Pro", 60)
	f.now = f.now.Add(time.Millisecond)
	check("Free", 20)
	if f.snapshot(t).Order.Status != BillingExpired {
		t.Fatal("expiry not recorded")
	}
	if _, err := f.engine.Act(1, "activate", f.id); err != BillingError(409) {
		t.Fatal("expired order revived")
	}
	for _, status := range []BillingStatus{BillingPastDue, BillingCanceled, BillingExpired} {
		other := newBillingFixture(t)
		other.transition(t, "activate", BillingActive)
		other.transition(t, "stop", status)
		if q := other.snapshot(t).Quota; q.Plan != "Free" || !q.BYOK {
			t.Fatal("unsafe quota fallback")
		}
	}
}

func TestBillingSandboxLimits(t *testing.T) {
	f := newBillingFixture(t)
	for i := range 25 {
		if i > 0 {
			view, err := f.engine.Act(1, "start", "")
			if err != nil {
				t.Fatal(err)
			}
			f.id = view.Order.ID
		}
		f.transition(t, fmt.Sprintf("activate-%d", i), BillingActive)
		f.transition(t, fmt.Sprintf("cancel-%d", i), BillingCanceled)
		f.now = f.now.Add(time.Second)
	}
	view := f.snapshot(t)
	if len(view.Invoices) != 24 || view.Invoices[0].IssuedAt != f.now.Add(-time.Second).UnixMilli() ||
		view.Invoices[23].IssuedAt != f.now.Add(-24*time.Second).UnixMilli() {
		t.Fatal("invoice history must retain the newest 24 entries")
	}
	for i := len(f.engine.events); i < billingEventLimit; i++ {
		f.engine.events[strconv.Itoa(i)] = billingEvent{}
	}
	if result, err := f.signed(billingBody("cancel-24", f.id, BillingCanceled), 0); err != nil || !result.Duplicate {
		t.Fatal("ledger pressure lost a recognized event")
	}
	next, err := f.engine.Act(1, "start", "")
	if err != nil {
		t.Fatal(err)
	}
	if _, err := f.engine.Act(1, "activate", next.Order.ID); err != BillingError(503) || !reflect.DeepEqual(next, f.snapshot(t)) {
		t.Fatal("full ledger allowed an untracked transition")
	}
}

func TestBillingLocalSimulationWithoutSharedSecret(t *testing.T) {
	t.Setenv("NEKO_BILLING_SANDBOX_ENABLE", "1")
	t.Setenv("NEKO_BILLING_SANDBOX_WEBHOOK_SECRET", "")
	if err := os.Unsetenv("NEKO_BILLING_SANDBOX_WEBHOOK_SECRET"); err != nil {
		t.Fatal(err)
	}
	s, err := NewBillingSandbox()
	if err != nil {
		t.Fatal(err)
	}
	view, err := s.Act(1, "start", "")
	if err != nil {
		t.Fatal(err)
	}
	raw := billingBody("external", view.Order.ID, BillingActive)
	ts := strconv.FormatInt(time.Now().Unix(), 10)
	if _, err := s.Webhook(raw, ts, billingSign(raw, ts)); err != BillingError(401) {
		t.Fatal("unconfigured key accepted external signature")
	}
	active, err := s.Act(1, "activate", view.Order.ID)
	if err != nil || active.Quota.Plan != "Pro" || len(active.Invoices) != 1 || active.Invoices[0].Amount != 0 {
		t.Fatal("sandbox local activation failed")
	}
}

func TestBillingDisabledAndOwnership(t *testing.T) {
	t.Setenv("NEKO_BILLING_SANDBOX_ENABLE", "")
	if _, err := NewBillingSandbox(); err != BillingError(501) {
		t.Fatal("enabled by default")
	}
	t.Setenv("NEKO_BILLING_SANDBOX_ENABLE", "1")
	t.Setenv("NEKO_BILLING_SANDBOX_WEBHOOK_SECRET", "short")
	if _, err := NewBillingSandbox(); err != BillingError(501) {
		t.Fatal("short key accepted")
	}
	f := newBillingFixture(t)
	if _, err := f.engine.Snapshot(0); err != BillingError(403) {
		t.Fatal("invalid account")
	}
	if _, err := f.engine.Act(-1, "start", ""); err != BillingError(403) {
		t.Fatal("invalid actor")
	}
	if _, err := f.engine.Act(1, "start", ""); err != BillingError(409) {
		t.Fatal("existing order replaced")
	}
	if _, err := f.engine.Act(1, "charge", f.id); err != BillingError(400) {
		t.Fatal("unsupported action")
	}
	if _, err := f.engine.Act(2, "activate", f.id); err != BillingError(409) {
		t.Fatal("foreign order activated")
	}
	if view, err := f.engine.Snapshot(2); err != nil || view.Order != nil || view.Quota.Plan != "Free" {
		t.Fatal("foreign data exposed")
	}
	t.Setenv("NEKO_BILLING_SANDBOX_ENABLE", "0")
	if _, err := f.engine.Act(1, "activate", f.id); err != BillingError(501) {
		t.Fatal("disabled sandbox writable")
	}
	if _, err := f.engine.Snapshot(1); err != BillingError(501) {
		t.Fatal("disabled sandbox readable")
	}
	if _, err := f.signed(billingBody("a", f.id, BillingActive), 0); err != BillingError(501) {
		t.Fatal("disabled webhook accepted")
	}
}
