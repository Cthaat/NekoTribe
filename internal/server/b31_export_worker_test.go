package server

import (
	"context"
	"database/sql"
	"database/sql/driver"
	"encoding/base64"
	"errors"
	"io"
	"strings"
	"sync"
	"testing"
)

type queueFixture struct {
	driverState
	job              string
	stage            []string
	body             string
	ownerRead        int
	attempts         int64
	state, code      string
	lease            *sync.Mutex
	claimed, release chan struct{}
}

type queueConnector struct {
	testConnector
	fixture *queueFixture
}

type queueConn struct {
	*testConn
	f *queueFixture
}

func (c queueConnector) Connect(context.Context) (driver.Conn, error) {
	return &queueConn{&testConn{state: c.state}, c.fixture}, nil
}

type queueRows struct {
	width int
	rows  [][]driver.Value
}

func (r *queueRows) Columns() []string { return make([]string, r.width) }
func (r *queueRows) Close() error      { return nil }
func (r *queueRows) Next(dst []driver.Value) error {
	if len(r.rows) == 0 {
		return io.EOF
	}
	copy(dst, r.rows[0])
	r.rows = r.rows[1:]
	return nil
}

const queueStamp = "2024-02-29T23:59:59.123Z"

func (c *queueConn) QueryContext(_ context.Context, q string, args []driver.NamedValue) (driver.Rows, error) {
	f := c.f
	switch {
	case strings.Contains(q, "AS export_utc"):
		return &queueRows{1, [][]driver.Value{{queueStamp}}}, nil
	case q == exportPage:
		return &queueRows{1, [][]driver.Value{{"q1-first"}, {"q1-second"}}}, nil
	case q == claimExport:
		f.job = args[0].Value.(string)
		if !strings.Contains(q, "FOR UPDATE SKIP LOCKED") || strings.Contains(q, "'failed'") {
			return nil, errors.New("unsafe claim")
		}
		if f.fail == "locked" || f.state == "failed" || f.lease != nil && !f.lease.TryLock() {
			return &queueRows{width: 5}, nil
		}
		if f.claimed != nil && f.job != "q1-second" {
			close(f.claimed)
			<-f.release
		}
		due := int64(0)
		if f.fail == "due" {
			due = 1
		}
		format := "json"
		if f.fail == "build" {
			format = "invalid"
		}
		return &queueRows{5, [][]driver.Value{{int64(42), format, queueStamp, due, f.attempts}}}, nil
	case q == latestAccountExportSQL:
		return &queueRows{1, [][]driver.Value{{"q1-test"}}}, nil
	case strings.Contains(q, "SELECT job_id, user_id, export_format, status, artifact_bytes") && strings.Contains(q, "TO_CHAR(failed_at"):
		return &queueRows{10, [][]driver.Value{{"q1-test", int64(42), "json", f.state, nil, queueStamp, queueStamp, f.code, queueStamp, int64(0)}}}, nil
	case strings.Contains(q, "SELECT status, content_type, payload_base64"):
		return &queueRows{5, [][]driver.Value{{"failed", nil, nil, nil, int64(0)}}}, nil
	case strings.Contains(q, "SELECT user_id FROM n_users WHERE user_id = :user_id FOR UPDATE"):
		return &queueRows{1, [][]driver.Value{{int64(42)}}}, nil
	case strings.Contains(q, "status IN ('pending','running') FETCH FIRST"):
		return &queueRows{width: 1}, nil
	case q == accountResourceSQL["posts"], q == accountResourceSQL["bookmarks"]:
		if args[0].Value != int64(42) {
			return nil, errors.New("wrong owner")
		}
		f.ownerRead++
		if q == accountResourceSQL["posts"] {
			return &queueRows{3, [][]driver.Value{{int64(5), "合成帖子", queueStamp}}}, nil
		}
		if f.fail == "snapshot" || (f.fail == "first" && f.job == "q1-first") {
			return nil, errors.New("unavailable")
		}
		return &queueRows{2, [][]driver.Value{{int64(8), queueStamp}}}, nil
	}
	return nil, errors.New("unexpected query")
}

func (c *queueConn) ExecContext(_ context.Context, q string, args []driver.NamedValue) (driver.Result, error) {
	f := c.f
	stage := ""
	switch {
	case q == "SET TRANSACTION ISOLATION LEVEL SERIALIZABLE":
		stage = "isolate"
	case strings.Contains(q, "INSERT INTO n_account_export_jobs") && strings.Contains(q, "'pending'"):
		if len(args) != 5 || args[1].Value != int64(42) || args[4].Value != "2024-03-01T23:59:59.123Z" {
			return nil, errors.New("invalid enqueue")
		}
		stage = "pending"
	case strings.Contains(q, "SET status = 'running'") && strings.Contains(q, "u.is_active = 1"):
		stage = "running"
	case strings.Contains(q, "attempt_count = attempt_count + 1"):
		if len(args) != 6 || args[3].Value != f.job || args[4].Value != int64(42) || args[5].Value != f.attempts ||
			!strings.Contains(q, "payload_base64 = NULL, artifact_bytes = NULL") ||
			!strings.Contains(q, "failed_at = CASE WHEN attempt_count + 1 >= :max_attempts THEN SYS_EXTRACT_UTC(SYSTIMESTAMP)") {
			return nil, errors.New("invalid failure update")
		}
		f.attempts++
		f.state, f.body = args[1].Value.(string), ""
		f.code, _ = args[0].Value.(string)
		if f.state != "failed" && args[0].Value != nil {
			return nil, errors.New("non-terminal error code must be null")
		}
		stage = f.state
	case strings.Contains(q, "SET status = 'ready'") && strings.Contains(q, "expires_at > SYS_EXTRACT_UTC"):
		stage = "ready"
		data, err := base64.StdEncoding.DecodeString(args[2].Value.(string))
		if err != nil || args[1].Value != int64(len(data)) || args[3].Value != f.job || args[4].Value != int64(42) {
			return nil, errors.New("invalid artifact")
		}
		f.body = string(data)
	case strings.Contains(q, "SET status = 'expired'") && strings.Contains(q, "payload_base64 = NULL"):
		stage = "expired"
	default:
		return nil, errors.New("unexpected write")
	}
	f.stage = append(f.stage, stage)
	if stage == f.fail {
		return driver.RowsAffected(0), nil
	}
	return driver.RowsAffected(1), nil
}

func exportWorkerFixture(t *testing.T, fail string) (*sql.Conn, *queueFixture) {
	t.Helper()
	f := &queueFixture{driverState: driverState{fail: fail}}
	db := sql.OpenDB(queueConnector{testConnector{&f.driverState}, f})
	conn, err := db.Conn(context.Background())
	if err != nil {
		t.Fatal(err)
	}
	t.Cleanup(func() {
		_ = conn.Close()
		_ = db.Close()
	})
	return conn, f
}

func TestB31ExportQueueAcceptsOnlyOnePendingWrite(t *testing.T) {
	for _, fail := range []string{"", "pending"} {
		conn, f := exportWorkerFixture(t, fail)
		tx, err := conn.BeginTx(context.Background(), nil)
		if err != nil {
			t.Fatal(err)
		}
		job, err := enqueueAccountExport(context.Background(), tx, 42, "json")
		_ = tx.Rollback()
		if (err == nil) != (fail == "") || f.ownerRead != 0 || f.commits != 0 {
			t.Fatalf("enqueue %s: %v", fail, err)
		}
		if err == nil && (job.Status != "pending" || !strings.HasPrefix(job.ID, "q1-") || job.ArtifactBytes != nil) {
			t.Fatal("pending job looks complete")
		}
	}
}

func TestB31ExportWorkerClaimRollbackAndExpiry(t *testing.T) {
	t.Setenv("NEKO_B31_EXPORT_MAX_ATTEMPTS", "5")
	for _, failure := range []string{"", "locked", "due", "running", "snapshot", "ready", "commit"} {
		conn, f := exportWorkerFixture(t, failure)
		status, err := processExport(context.Background(), conn, "q1-test")
		switch failure {
		case "":
			if err != nil || status != "ready" || f.commits != 1 || f.ownerRead != 2 ||
				!strings.Contains(f.body, "合成帖子") || !strings.Contains(f.body, queueStamp) {
				t.Fatalf("snapshot not published correctly: %v", err)
			}
		case "due":
			if err != nil || status != "expired" || f.commits != 1 || f.ownerRead != 0 {
				t.Fatal("expired work must only clean up")
			}
		case "locked":
			if err != nil || status != "skipped" || f.commits != 0 || f.ownerRead != 0 {
				t.Fatal("locked work was processed")
			}
		case "commit":
			if err == nil || f.commits != 1 {
				t.Fatal("failed commit must be reported")
			}
		default:
			if err == nil || f.rollbacks != 0 || f.commits != 1 || f.attempts != 1 || status != "pending" {
				t.Fatalf("failure %s did not persist retry", failure)
			}
			f.fail = ""
			result, err := processExport(context.Background(), conn, "q1-test")
			if err != nil || result != "ready" || f.commits != 2 {
				t.Fatal("retry could not complete")
			}
		}
	}
}

func TestB31ExportWorkerContinuesAfterBadSnapshot(t *testing.T) {
	t.Setenv("NEKO_B31_EXPORT_MAX_ATTEMPTS", "5")
	conn, f := exportWorkerFixture(t, "first")
	batch, after, err := workExportPage(context.Background(), conn, "q1-")
	if err != nil || batch.Failed != 1 || batch.Ready != 1 || after != "q1-" || f.rollbacks != 0 || f.commits != 2 {
		t.Fatalf("unexpected batch %+v %q %v", batch, after, err)
	}
}
