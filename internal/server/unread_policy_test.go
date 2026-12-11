package server

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"testing"
)

type policySampleFunc func(context.Context, int64, string) (unreadSummary, error)

func (f policySampleFunc) readUnreadSummary(ctx context.Context, id int64, accounts string) (unreadSummary, error) {
	return f(ctx, id, accounts)
}

func TestUnreadPolicyFileCannotGrantPlatformRole(t *testing.T) {
	path := filepath.Join(t.TempDir(), "accounts")
	read := unreadPolicyFile(path, "one@example.org")
	for _, tc := range []struct {
		live    string
		allowed bool
	}{
		{"", true},
		{" ONE@example.org ", true},
		{"one@example.org,another", false},
		{"another", false},
		{"\x00", false},
		{"\xff", false},
	} {
		if err := os.WriteFile(path, []byte(tc.live), 0600); err != nil {
			t.Fatal(err)
		}
		_, err := read()
		if (err == nil) != tc.allowed {
			t.Fatalf("unexpected policy decision for %q", tc.live)
		}
	}
}

func TestUnreadModeratorRevokedDuringSample(t *testing.T) {
	path := filepath.Join(t.TempDir(), "accounts")
	if err := os.WriteFile(path, []byte("moderator"), 0600); err != nil {
		t.Fatal(err)
	}
	read := unreadPolicyFile(path, " MODERATOR ")
	calls := 0
	repo := policySampleFunc(func(_ context.Context, _ int64, accounts string) (unreadSummary, error) {
		calls++
		if accounts == "moderator" {
			if err := os.WriteFile(path, nil, 0600); err != nil {
				t.Fatal(err)
			}
			return unreadSummary{Moderation: 2}, nil
		}
		return unreadSummary{}, nil
	})
	sample, err := authorizedUnreadSample(context.Background(), repo, 42, read)
	if err != nil || sample.Moderation != 0 || calls != 2 {
		t.Fatal("revoked sample escaped")
	}
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
	if _, err = authorizedUnreadSample(context.Background(), repo, 42, read); !errors.Is(err, errSessionStore) {
		t.Fatal("unavailable authority accepted")
	}
}
