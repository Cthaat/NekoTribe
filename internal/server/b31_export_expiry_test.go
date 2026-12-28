package server

import (
	"context"
	"database/sql"
	"database/sql/driver"
	"strings"
	"testing"
)

func TestB31ExportTimesUseOneDatabaseSample(t *testing.T) {
	const clock = `SELECT TO_CHAR(SYS_EXTRACT_UTC(SYSTIMESTAMP), 'YYYY-MM-DD"T"HH24:MI:SS.FF3"Z"') AS export_utc FROM dual`
	for _, sample := range []string{"2024-02-29T23:59:59.123Z", "not a timestamp", ""} {
		state := &driverState{queryRows: map[string]driver.Value{clock: sample}}
		db := sql.OpenDB(testConnector{state})
		tx, err := db.Begin()
		if err != nil {
			t.Fatal(err)
		}
		start, end, err := b31ExportTimes(context.Background(), tx)
		_ = tx.Rollback()
		_ = db.Close()
		if sample == "2024-02-29T23:59:59.123Z" {
			if err != nil || start != sample || end != "2024-03-01T23:59:59.123Z" {
				t.Fatalf("unexpected export window %q %q %v", start, end, err)
			}
		} else if err == nil {
			t.Fatal("invalid clock was accepted")
		}
	}
}

type exportCleanupConnector struct {
	testConnector
	count int64
}

type exportCleanupConn struct {
	*testConn
	count int64
}

func (c exportCleanupConnector) Connect(context.Context) (driver.Conn, error) {
	return &exportCleanupConn{&testConn{state: c.state}, c.count}, nil
}

func (c *exportCleanupConn) ExecContext(ctx context.Context, q string, args []driver.NamedValue) (driver.Result, error) {
	_, err := c.testConn.ExecContext(ctx, q, args)
	return driver.RowsAffected(c.count), err
}

func TestB31ExportCleanupRequiresOneOwnedJobAndCommit(t *testing.T) {
	for _, tc := range []struct {
		count int64
		fail  string
	}{
		{1, ""}, {0, ""}, {2, ""}, {1, "execute"}, {1, "commit"},
	} {
		ctx := context.Background()
		state := &driverState{fail: tc.fail}
		db := sql.OpenDB(exportCleanupConnector{testConnector{state}, tc.count})
		conn, err := db.Conn(ctx)
		if err != nil {
			t.Fatal(err)
		}
		err = b31ExpireExport(ctx, conn, 42, "job1")
		_ = conn.Close()
		_ = db.Close()
		if (err == nil) != (tc.count == 1 && tc.fail == "") {
			t.Fatalf("cleanup %+v: %v", tc, err)
		}
		if tc.count != 1 || tc.fail == "execute" {
			if state.commits != 0 || state.rollbacks != 1 {
				t.Fatalf("failed write was not rolled back: %+v", state)
			}
		} else if state.commits != 1 {
			t.Fatal("missing commit")
		}
		for _, clause := range []string{
			"artifact_bytes = NULL, payload_base64 = NULL",
			"job_id = :job_id AND user_id = :user_id",
			"status = 'expired' OR expires_at <= SYS_EXTRACT_UTC(SYSTIMESTAMP)",
		} {
			if !strings.Contains(state.sql, clause) {
				t.Fatalf("missing %q in %s", clause, state.sql)
			}
		}
		if len(state.args) != 2 || state.args[0].Value != "job1" || state.args[1].Value != int64(42) {
			t.Fatalf("unexpected cleanup binds: %v", state.args)
		}
	}
}
