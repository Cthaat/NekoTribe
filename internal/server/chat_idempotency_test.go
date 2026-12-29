package server

import (
	"context"
	"errors"
	"io"
	"net/http"
	"net/http/httptest"
	"strings"
	"sync"
	"sync/atomic"
	"testing"
	"time"

	"github.com/redis/go-redis/v9"
)

type idempotencyFixture struct {
	*memorySessions
	MessageIdempotencyStore
	writes, broadcasts atomic.Int64
	deny               atomic.Bool
	fail               error
	block              chan struct{}
	entered            chan struct{}
}

func newIdempotencyFixture() *idempotencyFixture {
	return &idempotencyFixture{memorySessions: store(), MessageIdempotencyStore: newMemoryMessageStore(time.Now)}
}

func (f *idempotencyFixture) SendChatMessage(ctx context.Context, user, channel int64, input chatSendInput, _ StorageURLPolicy) (chatMessage, error) {
	id := f.writes.Add(1)
	if f.block != nil && id == 1 {
		close(f.entered)
		select {
		case <-ctx.Done():
			return chatMessage{}, ctx.Err()
		case <-f.block:
		}
	}
	if f.fail != nil {
		return chatMessage{}, f.fail
	}
	return chatMessage{ID: id, ChannelID: channel, Kind: "text", Content: input.content, ThreadRootID: input.threadRoot}, nil
}
func (f *idempotencyFixture) CanReadChatChannel(context.Context, int64, int64) (bool, error) {
	return !f.deny.Load(), nil
}
func (*idempotencyFixture) Publish(context.Context, int64, string, map[string]interface{}) error {
	return nil
}
func (f *idempotencyFixture) PublishChatMessage(context.Context, chatMessage) error {
	f.broadcasts.Add(1)
	return nil
}

const receiptBody = `{"content":"hello <room>","media_ids":[2,3]}`

func (f *idempotencyFixture) send(user, channel int64, body string, keys ...string) *httptest.ResponseRecorder {
	w := httptest.NewRecorder()
	r := httptest.NewRequest("POST", "/api/v2/chat/channels/7/messages", strings.NewReader(body))
	for _, k := range keys {
		r.Header.Add("Idempotency-Key", k)
	}
	sendChatMessage(w, r, f, RefreshConfig{NotificationPublisher: f}, user, channel)
	return w
}

func TestChatIdempotencyLostResponseAndConcurrentRetry(t *testing.T) {
	f := newIdempotencyFixture()
	f.block, f.entered = make(chan struct{}), make(chan struct{})
	first := make(chan string, 1)
	var attempts atomic.Int64
	const retries = 12
	allEntered := make(chan struct{})
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		n := attempts.Add(1)
		if n == retries+1 {
			close(allEntered)
		}
		rec := httptest.NewRecorder()
		sendChatMessage(rec, r, f, RefreshConfig{NotificationPublisher: f}, 42, 7)
		if n == 1 {
			// The database and receipt are committed but no HTTP bytes reach the caller.
			first <- rec.Body.String()
			conn, _, err := w.(http.Hijacker).Hijack()
			if err != nil {
				t.Error("could not disconnect first response")
				return
			}
			_ = conn.Close()
			return
		}
		w.WriteHeader(rec.Code)
		_, _ = w.Write(rec.Body.Bytes())
	}))
	defer srv.Close()
	client := srv.Client()
	client.Timeout = 8 * time.Second
	post := func() (string, error) {
		req, err := http.NewRequest("POST", srv.URL+"/api/v2/chat/channels/7/messages", strings.NewReader(receiptBody))
		if err != nil {
			return "", err
		}
		req.Header.Set("Idempotency-Key", "mobile:request-1")
		res, err := client.Do(req)
		if err != nil {
			return "", err
		}
		defer res.Body.Close()
		if res.StatusCode != 200 {
			return "", errors.New("unexpected retry status")
		}
		body, err := io.ReadAll(res.Body)
		return string(body), err
	}
	lost := make(chan error, 1)
	go func() { _, err := post(); lost <- err }()
	select {
	case <-f.entered:
	case <-time.After(3 * time.Second):
		close(f.block)
		t.Fatal("initial write did not start")
	}
	if w := f.send(42, 7, `{"content":"changed"}`, "mobile:request-1"); w.Code != 409 || !strings.Contains(w.Body.String(), "40901") {
		t.Error("in-flight conflict accepted")
	}
	results := make(chan string, retries)
	for range retries {
		go func() {
			body, err := post()
			if err != nil {
				t.Error("concurrent retry failed")
			}
			results <- body
		}()
	}
	select {
	case <-allEntered:
	case <-time.After(3 * time.Second):
		t.Error("requests did not overlap")
	}
	close(f.block)
	if err := <-lost; err == nil {
		t.Fatal("response was not dropped")
	}
	want := <-first
	if !strings.Contains(want, `"message_id":1`) {
		t.Fatal("invalid first receipt")
	}
	for range retries {
		if got := <-results; got != want {
			t.Fatal("replay changed the committed response")
		}
	}
	if got, err := post(); err != nil || got != want || f.writes.Load() != 1 || f.broadcasts.Load() != 1 {
		t.Fatalf("writes=%d broadcasts=%d", f.writes.Load(), f.broadcasts.Load())
	}
}

func TestChatIdempotencyScopeDigestAndExpiry(t *testing.T) {
	f := newIdempotencyFixture()
	now := time.Unix(1000, 0)
	f.MessageIdempotencyStore = newMemoryMessageStore(func() time.Time { return now })
	key := "same-key"
	original := f.send(42, 7, receiptBody, key)
	if original.Code != 200 {
		t.Fatal("initial send failed")
	}
	for _, changed := range []string{`{"content":"edited"}`, `{"content":"hello <room>","media_ids":[3,2]}`, `{"content":"hello <room>","media_ids":[2,3],"reply_to_message_id":1}`} {
		if w := f.send(42, 7, changed, key); w.Code != 409 || !strings.Contains(w.Body.String(), "40901") {
			t.Fatal("changed body was accepted")
		}
	}
	for _, scope := range [][2]int64{{43, 7}, {42, 8}} {
		w := f.send(scope[0], scope[1], receiptBody, key)
		if w.Code != 200 || w.Body.String() == original.Body.String() {
			t.Fatal("cross-scope receipt")
		}
	}
	f.deny.Store(true)
	if w := f.send(42, 7, receiptBody, key); w.Code != 403 || strings.Contains(w.Body.String(), "hello") {
		t.Fatal("replayed after channel access was lost")
	}
	f.deny.Store(false)
	now = now.Add(messageReceiptTTL)
	if w := f.send(42, 7, receiptBody, key); w.Code != 200 || f.writes.Load() != 4 || f.broadcasts.Load() != 4 {
		t.Fatal("expiry did not permit a new send")
	}
}

func TestChatIdempotencyInputAndLegacy(t *testing.T) {
	f := newIdempotencyFixture()
	for _, keys := range [][]string{{""}, {"x", "x"}, {" x "}, {"a/b"}, {"a,b"}, {"中文"}, {strings.Repeat("a", 129)}} {
		if f.send(42, 7, receiptBody, keys...).Code != 400 {
			t.Fatal("invalid key accepted")
		}
	}
	const clientID = `{"content":"hello","client_message_id":"client-123"}`
	if f.send(42, 7, clientID, "other").Code != 400 || f.send(42, 7, `{"content":"x","client_message_id":42}`).Code != 400 || f.writes.Load() != 0 {
		t.Fatal("invalid client_message_id reached storage")
	}
	one := f.send(42, 7, clientID)
	two := f.send(42, 7, clientID, "client-123")
	if one.Code != 200 || one.Body.String() != two.Body.String() || f.writes.Load() != 1 {
		t.Fatal("client message ID was not replayed")
	}
	if f.send(42, 7, receiptBody, strings.Repeat("a", 128)).Code != 200 {
		t.Fatal("max length rejected")
	}
	if f.send(42, 7, receiptBody).Code != 200 || f.send(42, 7, receiptBody).Code != 200 || f.writes.Load() != 4 || f.broadcasts.Load() != 4 {
		t.Fatal("legacy sends were deduplicated")
	}
}

func TestChatIdempotencyFailuresAndOwnerFence(t *testing.T) {
	f := newIdempotencyFixture()
	f.fail = errChatAttachment
	if f.send(42, 7, receiptBody, "retry").Code != 400 {
		t.Fatal("write failure hidden")
	}
	f.fail = nil
	if f.send(42, 7, receiptBody, "retry").Code != 200 || f.writes.Load() != 2 || f.broadcasts.Load() != 1 {
		t.Fatal("rolled-back attempt poisoned retry")
	}
	f.fail = errChatCommitUnknown
	if f.send(42, 7, receiptBody, "uncertain").Code != 503 || f.send(42, 7, `{"content":"new"}`, "uncertain").Code != 409 || f.writes.Load() != 3 {
		t.Fatal("unknown commit released its claim")
	}
	now := time.Now()
	m := newMemoryMessageStore(func() time.Time { return now })
	_, _ = m.ReserveMessage(t.Context(), "k", "old", time.Second)
	now = now.Add(time.Second)
	if m.FinishMessage(t.Context(), "k", "old", "late", time.Second) == nil {
		t.Fatal("expired owner renewed its claim")
	}
	_, _ = m.ReserveMessage(t.Context(), "k", "new", time.Second)
	if m.FinishMessage(t.Context(), "k", "old", "", time.Second) == nil {
		t.Fatal("stale owner removed new claim")
	}
	ctx, cancel := context.WithCancel(t.Context())
	cancel()
	if _, err := waitForMessage(ctx, m, "k", "x", "d"); err == nil {
		t.Fatal("cancelled request obtained a claim")
	}
}

type receiptRedisStub struct {
	redisEventClient
	mu         sync.Mutex
	key, value string
	fail       bool
}

func (s *receiptRedisStub) Eval(_ context.Context, script string, keys []string, args ...any) *redis.Cmd {
	s.mu.Lock()
	defer s.mu.Unlock()
	if s.fail || len(keys) != 1 || args[len(args)-1] != messageReceiptTTL.Milliseconds() {
		return redis.NewCmdResult(nil, errors.New("unavailable"))
	}
	switch script {
	case reserveMessageLua:
		if s.value == "" {
			s.key, s.value = keys[0], args[0].(string)
		}
		return redis.NewCmdResult(s.value, nil)
	case finishMessageLua:
		if keys[0] != s.key || s.value != args[0] {
			return redis.NewCmdResult(int64(0), nil)
		}
		s.value = args[1].(string)
		return redis.NewCmdResult(int64(1), nil)
	}
	return redis.NewCmdResult(nil, errors.New("unexpected script"))
}

func TestChatIdempotencyRedisAdapter(t *testing.T) {
	shared := &receiptRedisStub{}
	cfg := RefreshConfig{NotificationPublisher: &UserEventPublisher{client: shared}}
	adapter, ok := messageStoreFor(OracleSessions{}, cfg).(redisMessageStore)
	if !ok || adapter.client != shared {
		t.Fatal("production send did not reuse the configured Redis client")
	}
	a, b := newIdempotencyFixture(), newIdempotencyFixture()
	a.MessageIdempotencyStore = adapter
	b.MessageIdempotencyStore = redisMessageStore{shared}
	first := a.send(42, 7, receiptBody, "private-client-key")
	second := b.send(42, 7, receiptBody, "private-client-key")
	if first.Code != 200 || first.Body.String() != second.Body.String() || b.writes.Load() != 0 || b.broadcasts.Load() != 0 || strings.Contains(shared.key, "private-client-key") {
		t.Fatal("Redis adapter did not replay across replicas")
	}
	shared.fail = true
	if w := b.send(42, 7, receiptBody, "private-client-key"); w.Code != 503 || b.writes.Load() != 0 {
		t.Fatal("Redis outage must not trigger an independent send")
	}
}
