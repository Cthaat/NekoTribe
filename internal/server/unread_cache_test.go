package server

import (
	"context"
	"errors"
	"testing"
)

type unreadCacheFixture struct {
	epoch     int64
	readCount int64
	valid     bool
	proofErr  error
}

func (f *unreadCacheFixture) readUnreadSummary(context.Context, int64, string) (unreadSummary, error) {
	f.readCount++
	return unreadSummary{Notifications: f.readCount}, nil
}

func (f *unreadCacheFixture) unreadStartSCN(context.Context) (int64, error) {
	return f.epoch, nil
}

func (f *unreadCacheFixture) unreadStillCurrent(_ context.Context, scn int64, _ unreadSummary) (bool, error) {
	return f.valid && scn == f.epoch, f.proofErr
}

func TestUnreadCacheRequiresCurrentProof(t *testing.T) {
	f := &unreadCacheFixture{epoch: 1, valid: true}
	connected := true
	cache := &unreadSampleCache{source: f, available: func(context.Context) bool { return connected }}
	read := func(id int64, accounts string, want int64) {
		t.Helper()
		got, err := cache.readUnreadSummary(context.Background(), id, accounts)
		if err != nil || got.Notifications != want {
			t.Fatalf("got count %d and error %v, want %d", got.Notifications, err, want)
		}
	}
	read(1, "admin", 1)
	read(1, "admin", 1)
	f.epoch++ // A row committed on a different instance with no hint.
	read(1, "admin", 2)
	read(1, "", 3)
	read(257, "", 4) // Same slot, distinct owner.
	read(1, "", 5)
	connected = false
	read(1, "", 6)
	connected = true
	f.valid = false // The authoritative time window closed.
	read(1, "", 7)
	f.proofErr = errors.New("flashback unavailable")
	read(1, "", 8)
}

type delayedUnreadFill struct {
	unreadCacheFixture
	waiting chan struct{}
	release chan struct{}
}

func (f *delayedUnreadFill) readUnreadSummary(ctx context.Context, id int64, accounts string) (unreadSummary, error) {
	if accounts == "admin" {
		close(f.waiting)
		<-f.release
		return unreadSummary{Moderation: 2}, nil
	}
	return f.unreadCacheFixture.readUnreadSummary(ctx, id, accounts)
}

func TestUnreadCacheDiscardsLateFill(t *testing.T) {
	f := &delayedUnreadFill{unreadCacheFixture: unreadCacheFixture{epoch: 1, valid: true}, waiting: make(chan struct{}), release: make(chan struct{})}
	cache := &unreadSampleCache{source: f, available: func(context.Context) bool { return true }}
	done := make(chan struct{})
	go func() {
		defer close(done)
		_, _ = cache.readUnreadSummary(context.Background(), 42, "admin")
	}()
	<-f.waiting
	current, err := cache.readUnreadSummary(context.Background(), 42, "")
	close(f.release)
	<-done
	if err != nil || current.Moderation != 0 {
		t.Fatal("invalid current sample")
	}
	again, err := cache.readUnreadSummary(context.Background(), 42, "")
	if err != nil || again != current || f.readCount != 1 {
		t.Fatal("late fill displaced current authority")
	}
}
