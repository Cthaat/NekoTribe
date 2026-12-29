package server

import (
	"context"
	"database/sql"
	"encoding/base64"
	"encoding/json"
	"errors"
	"io"
	"os"
	"time"
)

const latestAccountExportSQL = `SELECT job_id FROM n_account_export_jobs
 WHERE user_id = :user_id AND status IN ('pending','running','ready','failed')
 AND expires_at > SYS_EXTRACT_UTC(SYSTIMESTAMP)
 ORDER BY CASE WHEN status IN ('pending','running') THEN 0 ELSE 1 END, created_at DESC, job_id DESC
 FETCH FIRST 1 ROW ONLY`

func exportQueueEnabled() bool {
	return os.Getenv("NEKO_B31_EXPORT_QUEUE") == "1"
}

func exportMaxAttempts() int {
	limit, err := configInt(os.Getenv("NEKO_B31_EXPORT_MAX_ATTEMPTS"), 5, 1, 2147483647)
	if err != nil {
		return 5
	}
	return limit
}

const (
	exportSnapshotError = "EXPORT_SNAPSHOT_ERROR"
	exportBuildError    = "EXPORT_BUILD_ERROR"
	exportStorageError  = "EXPORT_STORAGE_ERROR"
	exportInactive      = "ACCOUNT_INACTIVE"
)

// Only expose defined codes, even when the row was written by another runtime.
func exportErrorCode(code string) *string {
	switch code {
	case exportSnapshotError, exportBuildError, exportStorageError, exportInactive:
		return &code
	}
	return nil
}

// Caller already holds the user lock and has checked for another active job.
func enqueueAccountExport(ctx context.Context, tx *sql.Tx, user int64, format string) (*b31ExportJob, error) {
	start, end, err := b31ExportTimes(ctx, tx)
	if err != nil {
		return nil, err
	}
	id := "q1-" + b31NewID()
	err = exportWrite(ctx, tx, `INSERT INTO n_account_export_jobs
		(job_id, user_id, export_format, status, created_at, expires_at)
		VALUES (:job_id, :user_id, :export_format, 'pending',
		        TO_TIMESTAMP(:created_at, `+b31ExportTimeMask+`), TO_TIMESTAMP(:expires_at, `+b31ExportTimeMask+`))`,
		sql.Named("job_id", id), sql.Named("user_id", user), sql.Named("export_format", format),
		sql.Named("created_at", start), sql.Named("expires_at", end))
	if err != nil {
		return nil, err
	}
	return &b31ExportJob{ID: id, UserID: user, Format: format, Status: "pending", CreatedAt: start, ExpiresAt: end}, nil
}

func exportWrite(ctx context.Context, tx *sql.Tx, query string, binds ...interface{}) error {
	result, err := tx.ExecContext(ctx, query, binds...)
	if err != nil {
		return err
	}
	if n, err := result.RowsAffected(); err != nil || n != 1 {
		return errors.New("unexpected export row count")
	}
	return nil
}

// Only consume the versioned IDs created by queue-aware producers. The first
// query is a discovery hint, never a claim. Page past failing and locked jobs.
const exportCandidate = `job_id LIKE 'q1-%' AND (status = 'pending' OR
	(status = 'ready' AND expires_at <= SYS_EXTRACT_UTC(SYSTIMESTAMP)))`

const exportPage = `SELECT job_id FROM n_account_export_jobs WHERE ` + exportCandidate + `
	AND job_id > :after_id ORDER BY job_id FETCH FIRST 16 ROWS ONLY`

const claimExport = `SELECT user_id, export_format, TO_CHAR(created_at, ` + b31ExportTimeMask + `),
	CASE WHEN expires_at <= SYS_EXTRACT_UTC(SYSTIMESTAMP) THEN 1 ELSE 0 END, attempt_count
	FROM n_account_export_jobs WHERE job_id = :job_id AND ` + exportCandidate + `
	FOR UPDATE SKIP LOCKED`

// The claim is held until the attempt and its resulting state commit together.
func recordExportFailure(ctx context.Context, tx *sql.Tx, job, owner sql.NamedArg, attempts int, code string) (string, error) {
	state := "pending"
	limit := exportMaxAttempts()
	if attempts+1 >= limit {
		state = "failed"
	}
	err := exportWrite(ctx, tx, `UPDATE n_account_export_jobs
		SET attempt_count = attempt_count + 1, last_error_code = :error_code, status = :new_status,
		    failed_at = CASE WHEN attempt_count + 1 >= :max_attempts THEN SYS_EXTRACT_UTC(SYSTIMESTAMP) END,
		    payload_base64 = NULL, artifact_bytes = NULL
		WHERE job_id = :job_id AND user_id = :user_id AND status IN ('pending','running')
		  AND attempt_count = :previous`,
		sql.Named("error_code", code), sql.Named("new_status", state),
		sql.Named("max_attempts", limit), job, owner, sql.Named("previous", attempts))
	if err != nil {
		return "", err
	}
	if err := tx.Commit(); err != nil {
		return "", err
	}
	if state == "failed" {
		maintenanceStats.failed.Add(1)
	}
	return state, errors.New(code)
}

// The row lock is the lease. Running is transaction-local, so a lost process
// leaves a pending job once Oracle rolls back the disconnected transaction.
func processExport(ctx context.Context, conn *sql.Conn, id string) (string, error) {
	tx, err := conn.BeginTx(ctx, nil)
	if err != nil {
		return "", err
	}
	defer tx.Rollback()
	if _, err := tx.ExecContext(ctx, "SET TRANSACTION ISOLATION LEVEL SERIALIZABLE"); err != nil {
		return "", err
	}
	var user int64
	var format, created string
	var due, attempts int
	job := sql.Named("job_id", id)
	err = tx.QueryRowContext(ctx, claimExport, job).Scan(&user, &format, &created, &due, &attempts)
	if errors.Is(err, sql.ErrNoRows) {
		return "skipped", nil
	}
	if err != nil {
		return "", err
	}
	owner := sql.Named("user_id", user)
	if due == 1 {
		err = exportWrite(ctx, tx, `UPDATE n_account_export_jobs SET status = 'expired', artifact_bytes = NULL, payload_base64 = NULL
			WHERE job_id = :job_id AND user_id = :user_id AND expires_at <= SYS_EXTRACT_UTC(SYSTIMESTAMP)`, job, owner)
		if err != nil {
			return "", err
		}
		return "expired", tx.Commit()
	}
	// Reserve time for recording a failed attempt if snapshot collection times out.
	work, cancel := context.WithTimeout(ctx, 2*time.Minute)
	defer cancel()
	fail := func(code string) (string, error) {
		return recordExportFailure(ctx, tx, job, owner, attempts, code)
	}
	result, err := tx.ExecContext(work, `UPDATE n_account_export_jobs j SET status = 'running'
		WHERE job_id = :job_id AND user_id = :user_id AND status = 'pending'
		AND EXISTS (SELECT 1 FROM n_users u WHERE u.user_id = j.user_id AND u.is_active = 1 AND u.status = 'active')`, job, owner)
	if err != nil {
		return fail(exportStorageError)
	}
	if n, err := result.RowsAffected(); err != nil || n != 1 {
		if err == nil && n == 0 {
			return fail(exportInactive)
		}
		return fail(exportStorageError)
	}
	snapshot, err := readAccountExport(work, tx, user)
	if err != nil {
		return fail(exportSnapshotError)
	}
	payload, mime, err := b31BuildExportPayload(user, format, created, snapshot)
	if err != nil {
		return fail(exportBuildError)
	}
	err = exportWrite(work, tx, `UPDATE n_account_export_jobs
		SET status = 'ready', last_error_code = NULL, failed_at = NULL,
		    content_type = :content_type, artifact_bytes = :artifact_bytes, payload_base64 = :payload_base64
		WHERE job_id = :job_id AND user_id = :user_id AND status = 'running'
		AND expires_at > SYS_EXTRACT_UTC(SYSTIMESTAMP)`,
		sql.Named("content_type", mime), sql.Named("artifact_bytes", len(payload)),
		sql.Named("payload_base64", base64.StdEncoding.EncodeToString(payload)), job, owner)
	if err != nil {
		return fail(exportStorageError)
	}
	return "ready", tx.Commit()
}

type exportBatch struct {
	Ready   int `json:"ready"`
	Expired int `json:"expired"`
	Skipped int `json:"skipped"`
	Failed  int `json:"failed"`
}

func exportIDs(ctx context.Context, conn *sql.Conn, after string) ([]string, error) {
	rows, err := conn.QueryContext(ctx, exportPage, sql.Named("after_id", after))
	if err != nil {
		return nil, err
	}
	defer rows.Close()
	var ids []string
	for rows.Next() {
		var id string
		if err := rows.Scan(&id); err != nil {
			return nil, err
		}
		ids = append(ids, id)
	}
	return ids, rows.Err()
}

func workExportPage(ctx context.Context, conn *sql.Conn, after string) (exportBatch, string, error) {
	var batch exportBatch
	pageCtx, cancel := context.WithTimeout(ctx, 15*time.Second)
	ids, err := exportIDs(pageCtx, conn, after)
	cancel()
	if err != nil {
		return batch, after, err
	}
	for _, id := range ids {
		if err := ctx.Err(); err != nil {
			return batch, after, err
		}
		// Drain the current transaction on SIGTERM, without claiming another row.
		jobCtx, stop := context.WithTimeout(context.WithoutCancel(ctx), 2*time.Minute+15*time.Second)
		result, err := processExport(jobCtx, conn, id)
		stop()
		after = id
		switch {
		case err != nil:
			batch.Failed++
		case result == "ready":
			batch.Ready++
		case result == "expired":
			batch.Expired++
		default:
			batch.Skipped++
		}
	}
	if len(ids) < 16 {
		after = "q1-"
	}
	return batch, after, nil
}

// RunExportWorker has no HTTP listener. Log counts only, never owners or files.
func RunExportWorker(ctx context.Context, once bool, output io.Writer) error {
	if !b31Enabled() || !exportQueueEnabled() {
		return errors.New("account export worker is disabled")
	}
	config, err := LoadConfig(os.LookupEnv)
	if err != nil {
		return err
	}
	db, err := OpenOracle(config)
	if err != nil {
		return err
	}
	defer CloseOracle(db)
	for ctx.Err() == nil {
		if err := runExportPass(ctx, db, once, output); err != nil {
			return err
		}
		if once {
			return nil
		}
		select {
		case <-ctx.Done():
			return nil
		case <-time.After(10 * time.Second):
		}
	}
	return nil
}

func runExportPass(ctx context.Context, db *sql.DB, once bool, output io.Writer) error {
	after := "q1-"
	failed := false
	for ctx.Err() == nil {
		openCtx, cancel := context.WithTimeout(ctx, 15*time.Second)
		conn, ok := b31OpenOracleConn(openCtx, OracleSessions{DB: db})
		cancel()
		if !ok {
			if ctx.Err() != nil {
				return nil
			}
			return errors.New("account export schema unavailable")
		}
		batch, next, err := workExportPage(ctx, conn, after)
		_ = conn.Close()
		if ctx.Err() != nil {
			return nil
		}
		if err != nil {
			return err
		}
		if once || batch != (exportBatch{}) {
			if err := json.NewEncoder(output).Encode(batch); err != nil {
				return err
			}
		}
		failed = failed || batch.Failed != 0
		if next == "q1-" {
			if once && failed {
				return errors.New("one or more export jobs failed")
			}
			return nil
		}
		after = next
	}
	return nil
}
