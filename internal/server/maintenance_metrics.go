package server

import (
	"context"
	"database/sql"
	"fmt"
	"strconv"
	"strings"
	"sync/atomic"
	"time"
)

// Counters are per process. Queue depths are shared across replicas and must
// be scraped from Oracle even when API sweepers are disabled.
var maintenanceStats struct {
	failed, cleaned atomic.Uint64
	heartbeat       atomic.Int64
}

const (
	pendingExportsSQL = `SELECT COUNT(*) FROM n_account_export_jobs WHERE status = 'pending' AND expires_at > SYS_EXTRACT_UTC(SYSTIMESTAMP)`
	deleteBacklogSQL  = `SELECT COUNT(*) FROM n_media_delete_outbox WHERE state IN ('pending','claimed','held')`
)

func maintenanceMetrics(ctx context.Context, db *sql.DB) string {
	ctx, cancel := context.WithTimeout(ctx, 2*time.Second)
	defer cancel()
	count := func(query string) string {
		var n int64
		if db == nil || db.QueryRowContext(ctx, query).Scan(&n) != nil {
			// Do not report a healthy empty queue on schema or database failures.
			return "NaN"
		}
		return strconv.FormatInt(n, 10)
	}
	var out strings.Builder
	fmt.Fprintf(&out, "# TYPE export_jobs_pending gauge\nexport_jobs_pending %s\n", count(pendingExportsSQL))
	fmt.Fprintf(&out, "# TYPE export_jobs_failed_total counter\nexport_jobs_failed_total %d\n", maintenanceStats.failed.Load())
	fmt.Fprintf(&out, "# TYPE media_delete_outbox_backlog gauge\nmedia_delete_outbox_backlog %s\n", count(deleteBacklogSQL))
	fmt.Fprintf(&out, "# TYPE multipart_expired_cleaned_total counter\nmultipart_expired_cleaned_total %d\n", maintenanceStats.cleaned.Load())
	fmt.Fprintf(&out, "# TYPE worker_heartbeat_timestamp_seconds gauge\nworker_heartbeat_timestamp_seconds %d\n", maintenanceStats.heartbeat.Load())
	return out.String()
}
