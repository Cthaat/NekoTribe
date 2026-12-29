package server

import (
	"context"
	"database/sql"
	"errors"
	"strings"
	"testing"
)

type unreadCacheFixture struct {
	epoch     int64
	readCount int64
	valid     bool
	proofErr  error
	freshErr  error
}

func (f *unreadCacheFixture) readUnreadSummary(context.Context, int64, string) (unreadSummary, error) {
	f.readCount++
	if f.freshErr != nil {
		return unreadSummary{}, f.freshErr
	}
	return unreadSummary{Notifications: f.readCount, domain: sql.NullString{String: "fixture", Valid: true}}, nil
}

func (f *unreadCacheFixture) unreadStartSCN(context.Context) (unreadStamp, error) {
	return unreadStamp{f.epoch, "fixture", "views"}, nil
}

func (f *unreadCacheFixture) unreadStillCurrent(_ context.Context, stamp unreadStamp, _ unreadSummary) (unreadProofResult, error) {
	if !f.valid || f.proofErr != nil {
		return unreadUnverified, f.proofErr
	}
	if stamp.scn != f.epoch {
		return unreadChanged, nil
	}
	return unreadCurrent, nil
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

func TestUnreadCacheProofUsesCurrentViews(t *testing.T) {
	for _, predicate := range []string{"v.data_domain=:domain", "d.fingerprint=:fingerprint",
		"v_user_profile_public WHERE 1=0", "v_group_invite_details WHERE 1=0", "FROM all_policies",
		"p.text_length=LENGTHB(p.text_vc)", "i.text_length=LENGTHB(i.text_vc)",
		"u.is_active=1 AND u.status='active'", "SYS_EXTRACT_UTC(v.sampled)>=b.origin",
		"<b.origin+INTERVAL '5' SECOND", "CAST(v.sampled AS TIMESTAMP(9))<=b.expiry"} {
		if !strings.Contains(unreadProofSQL, predicate) {
			t.Fatal("cache proof missing authoritative predicate", predicate)
		}
	}
	f := &unreadCacheFixture{epoch: 7, valid: true}
	c := &unreadSampleCache{source: f, available: func(context.Context) bool { return true }}
	ctx := context.Background()
	if _, err := c.readUnreadSummary(ctx, 42, ""); err != nil {
		t.Fatal(err)
	}
	f.proofErr = errors.New("view SELECT revoked")
	f.freshErr = f.proofErr
	if row, err := c.readUnreadSummary(ctx, 42, ""); !errors.Is(err, f.freshErr) || row != (unreadSummary{}) {
		t.Fatal("unreadable source reused a cached result")
	}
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
		return unreadSummary{Moderation: 2, domain: sql.NullString{String: "fixture", Valid: true}}, nil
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
