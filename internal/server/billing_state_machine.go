package server

import (
	"bytes"
	"crypto/hmac"
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"encoding/json"
	"io"
	"net/http"
	"os"
	"regexp"
	"strconv"
	"sync"
	"time"
	"unicode/utf8"
)

type BillingStatus string

const (
	BillingPendingPayment    BillingStatus = "pending_payment"
	BillingActive            BillingStatus = "active"
	BillingPastDue           BillingStatus = "past_due"
	BillingCancelAtPeriodEnd BillingStatus = "cancel_at_period_end"
	BillingCanceled          BillingStatus = "canceled"
	BillingExpired           BillingStatus = "expired"

	BillingMaxWebhookBytes = 4096
	billingPeriodDays      = 30
	billingEventLimit      = 50000
)

func (from BillingStatus) allows(to BillingStatus) bool {
	switch from {
	case BillingPendingPayment:
		return to == BillingActive
	case BillingActive:
		return to == BillingPastDue || to == BillingCancelAtPeriodEnd || to == BillingCanceled || to == BillingExpired
	case BillingPastDue, BillingCancelAtPeriodEnd:
		return to == BillingCanceled || to == BillingExpired
	}
	return false
}

// BillingError contains only an HTTP status. No account, token or webhook
// contents should enter the error response or the application log.
type BillingError int

func (e BillingError) StatusCode() int { return int(e) }
func (e BillingError) Error() string {
	if e == http.StatusNotImplemented {
		return "Billing sandbox disabled"
	}
	return "Sandbox request rejected"
}

// Times in the sandbox JSON API are Unix milliseconds. Pending orders have
// no period. Webhook timestamps, in contrast, are Unix seconds.
type BillingOrder struct {
	ID          string        `json:"id"`
	Status      BillingStatus `json:"status"`
	PeriodStart *int64        `json:"periodStart"`
	PeriodEnd   *int64        `json:"periodEnd"`
}

type BillingInvoice struct {
	Reference string `json:"reference"`
	IssuedAt  int64  `json:"issuedAt"`
	Amount    int64  `json:"amount"`
}

type BillingQuota struct {
	Plan          string `json:"plan"`
	ActorLimit    int64  `json:"actorLimit"`
	WindowSeconds int64  `json:"windowSeconds"`
	BYOK          bool   `json:"byok"`
}

type BillingSnapshot struct {
	Sandbox    bool             `json:"sandbox"`
	PeriodDays int              `json:"periodDays"`
	Plans      map[string]int64 `json:"plans"`
	Order      *BillingOrder    `json:"order"`
	Quota      BillingQuota     `json:"quota"`
	Invoices   []BillingInvoice `json:"invoices"`
}

func billingProLimit() int64 {
	return min(3*aiQuotaContract.ActorLimit, aiQuotaContract.ServiceLimit)
}

// ResolveBillingQuota is a preview only. It never reserves live service
// capacity, changes provider credentials or disables BYOK.
func ResolveBillingQuota(order *BillingOrder, now time.Time) BillingQuota {
	q := BillingQuota{"Free", aiQuotaContract.ActorLimit, aiQuotaContract.WindowMilliseconds / 1000, true}
	if order != nil && (order.Status == BillingActive || order.Status == BillingCancelAtPeriodEnd) &&
		order.PeriodStart != nil && order.PeriodEnd != nil &&
		*order.PeriodStart <= now.UnixMilli() && now.UnixMilli() < *order.PeriodEnd {
		q.Plan, q.ActorLimit = "Pro", billingProLimit()
	}
	return q
}

type billingAccount struct {
	order    BillingOrder
	invoices []BillingInvoice
}

type billingEvent struct {
	id, orderID string
	status      BillingStatus
}

type BillingWebhookResult struct {
	Duplicate bool `json:"duplicate"`
}

// BillingSandbox is a single-process simulation. Share one instance for all
// users and callbacks. Restarting the process discards all sandbox state.
type BillingSandbox struct {
	mu       sync.Mutex
	key      []byte
	now      func() time.Time
	accounts map[int64]*billingAccount
	owners   map[string]int64
	events   map[string]billingEvent
}

func (*BillingSandbox) String() string   { return "BillingSandbox(redacted)" }
func (*BillingSandbox) GoString() string { return "BillingSandbox(redacted)" }

func NewBillingSandbox() (*BillingSandbox, error) {
	if os.Getenv("NEKO_BILLING_SANDBOX_ENABLE") != "1" {
		return nil, BillingError(http.StatusNotImplemented)
	}
	secret, configured := os.LookupEnv("NEKO_BILLING_SANDBOX_WEBHOOK_SECRET")
	key := []byte(secret)
	if !configured {
		// An unconfigured sandbox accepts only in-process simulation actions.
		key = make([]byte, 32)
		if _, err := rand.Read(key); err != nil {
			return nil, BillingError(http.StatusServiceUnavailable)
		}
	}
	if len(key) < 32 {
		return nil, BillingError(http.StatusNotImplemented)
	}
	return &BillingSandbox{key: key, now: time.Now, accounts: make(map[int64]*billingAccount),
		owners: make(map[string]int64), events: make(map[string]billingEvent)}, nil
}

func (s *BillingSandbox) enabled() bool {
	return s != nil && len(s.key) >= 32 && os.Getenv("NEKO_BILLING_SANDBOX_ENABLE") == "1"
}

// Called under mu. A callback arriving at the exact period end may not
// revive the old contract or extend its quota.
func (s *BillingSandbox) current(user int64, now time.Time) *billingAccount {
	a := s.accounts[user]
	if a != nil && a.order.PeriodEnd != nil && now.UnixMilli() >= *a.order.PeriodEnd && a.order.Status.allows(BillingExpired) {
		a.order.Status = BillingExpired
	}
	return a
}

func billingSnapshot(a *billingAccount, now time.Time) BillingSnapshot {
	view := BillingSnapshot{Sandbox: true, PeriodDays: billingPeriodDays,
		Plans: map[string]int64{"Free": aiQuotaContract.ActorLimit, "Pro": billingProLimit()}, Invoices: []BillingInvoice{}}
	if a != nil {
		order := a.order
		if order.PeriodStart != nil && order.PeriodEnd != nil {
			start, end := *order.PeriodStart, *order.PeriodEnd
			order.PeriodStart, order.PeriodEnd = &start, &end
		}
		view.Order = &order
		view.Invoices = append(view.Invoices, a.invoices...)
	}
	view.Quota = ResolveBillingQuota(view.Order, now)
	return view
}

func (s *BillingSandbox) Snapshot(user int64) (BillingSnapshot, error) {
	if !s.enabled() {
		return BillingSnapshot{}, BillingError(http.StatusNotImplemented)
	}
	if user <= 0 || user > maxSocketID {
		return BillingSnapshot{}, BillingError(http.StatusForbidden)
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	now := s.now()
	return billingSnapshot(s.current(user, now), now), nil
}

// Act accepts only a verified session's owner ID. Local simulation and signed
// webhooks use the same transition and event ledger, under the same lock.
func (s *BillingSandbox) Act(user int64, action, orderID string) (BillingSnapshot, error) {
	if !s.enabled() {
		return BillingSnapshot{}, BillingError(http.StatusNotImplemented)
	}
	if user <= 0 || user > maxSocketID {
		return BillingSnapshot{}, BillingError(http.StatusForbidden)
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	now := s.now()
	a := s.current(user, now)
	switch action {
	case "start":
		if a != nil && a.order.Status != BillingExpired && a.order.Status != BillingCanceled {
			return BillingSnapshot{}, BillingError(http.StatusConflict)
		}
		id, err := randomUUID()
		if err != nil {
			return BillingSnapshot{}, BillingError(http.StatusServiceUnavailable)
		}
		if a == nil {
			a = &billingAccount{}
			s.accounts[user] = a
		} else {
			delete(s.owners, a.order.ID)
		}
		a.order = BillingOrder{ID: id, Status: BillingPendingPayment}
		s.owners[id] = user
	case "activate", "cancel":
		if a == nil || a.order.ID != orderID {
			return BillingSnapshot{}, BillingError(http.StatusConflict)
		}
		status := BillingActive
		if action == "cancel" {
			status = BillingCancelAtPeriodEnd
		}
		id, err := randomUUID()
		if err != nil {
			return BillingSnapshot{}, BillingError(http.StatusServiceUnavailable)
		}
		if _, err := s.apply(billingEvent{id, orderID, status}, now); err != nil {
			return BillingSnapshot{}, err
		}
	default:
		return BillingSnapshot{}, BillingError(http.StatusBadRequest)
	}
	return billingSnapshot(a, now), nil
}

var (
	billingEventID   = regexp.MustCompile(`^[A-Za-z0-9][A-Za-z0-9._:-]{0,95}$`)
	billingOrderID   = regexp.MustCompile(`^[0-9a-f-]{36}$`)
	billingTimestamp = regexp.MustCompile(`^[1-9][0-9]{9}$`)
	billingSignature = regexp.MustCompile(`^[0-9a-f]{64}$`)
)

// Reject duplicate keys and case aliases as well as unknown fields. The
// authenticated byte sequence must have a single interpretation.
func parseBillingEvent(raw []byte) (billingEvent, bool) {
	var event billingEvent
	d := json.NewDecoder(bytes.NewReader(raw))
	if tok, err := d.Token(); err != nil || tok != json.Delim('{') || !utf8.Valid(raw) {
		return event, false
	}
	for range 3 {
		name, err := d.Token()
		if err != nil {
			return event, false
		}
		var value string
		if d.Decode(&value) != nil || value == "" {
			return event, false
		}
		switch name {
		case "webhook_event_id":
			event.id = value
		case "order_id":
			event.orderID = value
		case "status":
			event.status = BillingStatus(value)
		default:
			return event, false
		}
	}
	if tok, err := d.Token(); err != nil || tok != json.Delim('}') {
		return event, false
	}
	if _, err := d.Token(); err != io.EOF || !billingEventID.MatchString(event.id) || !billingOrderID.MatchString(event.orderID) {
		return event, false
	}
	switch event.status {
	case BillingPendingPayment, BillingActive, BillingPastDue, BillingCancelAtPeriodEnd, BillingCanceled, BillingExpired:
		return event, true
	}
	return event, false
}

// Webhook authenticates the exact body before decoding or consulting the
// replay ledger. A retry still requires a valid, fresh signature.
func (s *BillingSandbox) Webhook(raw []byte, timestamp, signature string) (BillingWebhookResult, error) {
	if !s.enabled() {
		return BillingWebhookResult{}, BillingError(http.StatusNotImplemented)
	}
	if len(raw) > BillingMaxWebhookBytes {
		return BillingWebhookResult{}, BillingError(http.StatusRequestEntityTooLarge)
	}
	if !billingTimestamp.MatchString(timestamp) || !billingSignature.MatchString(signature) {
		return BillingWebhookResult{}, BillingError(http.StatusUnauthorized)
	}
	seconds, _ := strconv.ParseInt(timestamp, 10, 64)
	provided, _ := hex.DecodeString(signature)
	mac := hmac.New(sha256.New, s.key)
	mac.Write([]byte(timestamp + "."))
	mac.Write(raw)
	if !hmac.Equal(mac.Sum(nil), provided) {
		return BillingWebhookResult{}, BillingError(http.StatusUnauthorized)
	}
	s.mu.Lock()
	defer s.mu.Unlock()
	now := s.now()
	if delta := now.Unix() - seconds; delta < -300 || delta > 300 {
		return BillingWebhookResult{}, BillingError(http.StatusUnauthorized)
	}
	event, ok := parseBillingEvent(raw)
	if !ok {
		return BillingWebhookResult{}, BillingError(http.StatusBadRequest)
	}
	return s.apply(event, now)
}

// Caller holds mu across deduplication, transition and zero-value invoicing.
func (s *BillingSandbox) apply(event billingEvent, now time.Time) (BillingWebhookResult, error) {
	if prior, ok := s.events[event.id]; ok {
		if prior != event {
			return BillingWebhookResult{}, BillingError(http.StatusConflict)
		}
		return BillingWebhookResult{Duplicate: true}, nil
	}
	a := s.current(s.owners[event.orderID], now)
	if a == nil || a.order.ID != event.orderID || !a.order.Status.allows(event.status) {
		return BillingWebhookResult{}, BillingError(http.StatusConflict)
	}
	if len(s.events) >= billingEventLimit {
		return BillingWebhookResult{}, BillingError(http.StatusServiceUnavailable)
	}
	if event.status == BillingActive {
		start, end := now.UnixMilli(), now.Add(billingPeriodDays*24*time.Hour).UnixMilli()
		a.order.PeriodStart, a.order.PeriodEnd = &start, &end
		invoice := BillingInvoice{Reference: "SB-" + event.orderID[len(event.orderID)-8:], IssuedAt: start, Amount: 0}
		a.invoices = append([]BillingInvoice{invoice}, a.invoices[:min(23, len(a.invoices))]...)
	}
	a.order.Status = event.status
	s.events[event.id] = event
	return BillingWebhookResult{}, nil
}
