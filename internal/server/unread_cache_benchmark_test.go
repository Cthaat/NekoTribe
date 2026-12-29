package server

import (
	"context"
	"database/sql"
	"database/sql/driver"
	"errors"
	"strings"
	"testing"
	"time"
)

// Count actual database/sql statements, not calls to the cache wrapper.
// The driver simulates database time, view changes and remote commits.
type unreadSQLCounts struct{ aggregate, metadata, proof int }

type unreadSQLFixture struct {
	testConnector
	counts                   unreadSQLCounts
	scn, restricted          int64
	views                    string
	now, expiry              time.Time
	denied, proofUnavailable bool
}

func (f *unreadSQLFixture) Connect(context.Context) (driver.Conn, error) {
	return &unreadCountingConn{&testConn{f.state}, f}, nil
}

type unreadCountingConn struct {
	*testConn
	f *unreadSQLFixture
}

const unreadNanos = "2006-01-02T15:04:05.000000000"

func (c *unreadCountingConn) QueryContext(_ context.Context, q string, args []driver.NamedValue) (driver.Rows, error) {
	f := c.f
	switch q {
	case unreadSummarySQL:
		f.counts.aggregate++
		if f.denied {
			return nil, sql.ErrNoRows
		}
		var expiry driver.Value
		var pending int64
		if !f.expiry.Before(f.now) {
			expiry = f.expiry.Format(unreadNanos)
			pending = 1
		}
		return &alertRows{values: []driver.Value{1, 0, 2, f.restricted, pending, f.restricted,
			f.now.Format("2006-01-02T15:04:05.000Z"), f.now.Format(unreadNanos + "Z"), expiry, "db"}}, nil
	case unreadStampSQL:
		f.counts.metadata++
		return &alertRows{values: []driver.Value{f.scn, "db", f.views}}, nil
	case unreadProofSQL:
		f.counts.proof++
		if f.denied || f.proofUnavailable {
			return nil, errors.New("proof unavailable")
		}
		binds := map[string]driver.Value{}
		for _, arg := range args {
			binds[arg.Name] = arg.Value
		}
		origin, err := time.Parse(unreadNanos+"Z", binds["sampled"].(string))
		if err != nil {
			return nil, err
		}
		valid := int64(1)
		if binds["viewer"] != int64(42) || binds["domain"] != "db" || binds["fingerprint"] != f.views ||
			f.now.Before(origin) || f.now.Sub(origin) >= 5*time.Second {
			valid = 0
		} else if expiry, ok := binds["expiry"].(string); ok && f.now.Format(unreadNanos) > expiry {
			valid = 0
		} else if binds["start_scn"] != f.scn {
			valid = -1
		}
		return &alertRows{values: []driver.Value{valid}}, nil
	default:
		return nil, errors.New("unexpected unread SQL")
	}
}

func newUnreadSQLFixture(t testing.TB) (*unreadSQLFixture, *unreadSampleCache) {
	t.Helper()
	f := &unreadSQLFixture{testConnector: testConnector{&driverState{}}, scn: 10, restricted: 4, views: "v1", now: time.Unix(1700000000, 123456789).UTC()}
	db := sql.OpenDB(f)
	t.Cleanup(func() { db.Close() })
	return f, &unreadSampleCache{source: OracleSessions{db}, available: func(context.Context) bool { return true }}
}

func TestUnreadCacheSQLCounts(t *testing.T) {
	for _, q := range []string{unreadStampSQL, unreadProofSQL} {
		if strings.Contains(q, "COUNT(") || strings.Contains(q, "MIN(") || strings.Contains(q, unreadDirectCountSQL) || strings.Contains(q, unreadInvitationsSQL) {
			t.Fatal("aggregate work hidden in metadata or proof")
		}
	}
	if strings.Count(unreadProofSQL, "VERSIONS BETWEEN SCN") != 14 ||
		!strings.Contains(unreadProofSQL, "VERSIONS_ENDSCN > :start_scn") {
		t.Fatal("incomplete commit fence")
	}
	f, c := newUnreadSQLFixture(t)
	before := UnreadSummaryStages()
	run := func(stage string, r unreadSummaryReader, want unreadSQLCounts) unreadSummary {
		t.Helper()
		f.counts = unreadSQLCounts{}
		row, err := r.readUnreadSummary(t.Context(), 42, "admin")
		if err != nil || f.counts != want || row.Moderation != f.restricted || row.Channels != f.restricted {
			t.Fatalf("%s: got %+v, want %+v, err=%v", stage, f.counts, want, err)
		}
		t.Logf("%s aggregate=%d standalone_metadata=%d proof=%d", stage, f.counts.aggregate, f.counts.metadata, f.counts.proof)
		return row
	}
	run("off", c.source, unreadSQLCounts{1, 0, 0})
	cold := run("cold", c, unreadSQLCounts{1, 1, 1})
	f.now = f.now.Add(time.Second)
	if hit := run("hit", c, unreadSQLCounts{0, 0, 1}); hit != cold {
		t.Fatal("hit renewed sample time")
	}
	f.scn++
	f.restricted = 0
	run("commit_invalidated", c, unreadSQLCounts{1, 1, 2})
	for stage, n := range UnreadSummaryStages() {
		if n-before[stage] != 1 {
			t.Fatalf("wrong %s count", stage)
		}
	}
	run("refilled", c, unreadSQLCounts{0, 0, 1})
}

func TestUnreadVerifiedSnapshotBoundaries(t *testing.T) {
	f, c := newUnreadSQLFixture(t)
	read := func(want int) {
		t.Helper()
		_, err := c.readUnreadSummary(t.Context(), 42, "")
		if err != nil || f.counts.aggregate != want {
			t.Fatalf("aggregate=%d want=%d err=%v", f.counts.aggregate, want, err)
		}
	}
	f.expiry = f.now.Add(time.Second)
	read(1)
	f.now = f.expiry
	read(1)
	f.now = f.now.Add(time.Nanosecond)
	read(2)
	f.now = f.now.Add(5*time.Second - time.Nanosecond)
	read(2)
	f.now = f.now.Add(time.Nanosecond)
	read(3)
	f.views = "replacement"
	read(4)
	f.proofUnavailable = true
	read(5)
	read(6)
	f.proofUnavailable = false
	read(7)
	f.denied = true
	if row, err := c.readUnreadSummary(t.Context(), 42, ""); !errors.Is(err, sql.ErrNoRows) || row.Moderation != 0 || row.Channels != 0 {
		t.Fatal("revoked account received cached counts")
	}
}
