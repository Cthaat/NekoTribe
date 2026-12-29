package server

import (
	"context"
	"database/sql"
	"database/sql/driver"
	"errors"
	"fmt"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
	"time"
)

func TestMaintenanceWorkerPlan(t *testing.T) {
	t.Setenv("GO_B31_ENABLE", "1")
	t.Setenv("NEKO_B31_EXPORT_QUEUE", "1")
	for _, value := range []string{"", "all", "export,export", "post-drafts,", "bad-task"} {
		if _, err := maintenanceTasks(value); err == nil {
			t.Fatalf("unsafe task selection %q", value)
		}
	}
	names, err := maintenanceTasks("export, media-delete,multipart-reconcile,call-history,ban-expiry,post-drafts")
	cfg := RefreshConfig{LocalStorage: LocalStorageConfig{mediaDraft: true, provider: "s3", s3: &s3Storage{}, storeID: "media-eu.1"}, callHistory: callHistoryConfig{read: true}}
	repo := OracleSessions{}
	plan, planErr := repo.maintenancePlan(names, cfg, true, io.Discard, nil)
	if err != nil || planErr != nil || len(plan) != 6 {
		t.Fatalf("six-task plan: %v %v", err, planErr)
	}
	var order []string
	for i, task := range plan {
		if task.name != names[i] || task.interval <= 0 || task.run == nil {
			t.Fatal("invalid task")
		}
		plan[i].run = func(context.Context) error {
			order = append(order, task.name)
			if task.name == "media-delete" {
				return errors.New("private")
			}
			return nil
		}
	}
	if err := runMaintenance(t.Context(), plan, true); err == nil || strings.Contains(err.Error(), "private") || strings.Join(order, ",") != strings.Join(names, ",") {
		t.Fatalf("once: %v, %v", order, err)
	}
	t.Setenv("NEKO_B31_EXPORT_QUEUE", "0")
	if _, err := repo.maintenancePlan(names, cfg, true, io.Discard, nil); err == nil {
		t.Fatal("export queue feature gate bypassed")
	}
	if err := RunExportWorker(t.Context(), true, io.Discard); err == nil {
		t.Fatal("alias bypassed export queue feature gate")
	}
	t.Setenv("NEKO_MAINTENANCE_TASKS", "")
	if err := RunMaintenanceWorker(t.Context(), true, io.Discard); err == nil {
		t.Fatal("no tasks selected")
	}
}

func TestMaintenanceWorkerGracefulShutdown(t *testing.T) {
	for _, once := range []bool{false, true} {
		ctx, cancel := context.WithCancel(t.Context())
		calls := 0
		task := maintenanceTask{name: "sample", interval: time.Millisecond, timeout: time.Minute, run: func(work context.Context) error {
			calls++
			if once || calls == 2 {
				cancel()
			}
			if work.Err() != nil {
				t.Error("shutdown interrupted an in-flight iteration")
			}
			return nil
		}}
		err := runMaintenance(ctx, []maintenanceTask{task}, once)
		cancel()
		if err != nil || once && calls != 1 || !once && calls != 2 {
			t.Fatalf("once=%v calls=%d err=%v", once, calls, err)
		}
	}
}

func TestMediaDeleteLeaseFencing(t *testing.T) {
	state := &driverState{}
	db := sql.OpenDB(exportCleanupConnector{testConnector{state}, 0})
	defer db.Close()
	repo := OracleSessions{db}
	_, err := repo.claimDelete(t.Context(), deleteJob{1, "original"}, "s3", "media-eu.1")
	if !errors.Is(err, sql.ErrNoRows) || state.commits != 0 || state.rollbacks != 1 ||
		!strings.Contains(state.sql, "lease_epoch=lease_epoch+1") || !strings.Contains(state.sql, dueMediaDelete) {
		t.Fatal("contended claim must skip without committing")
	}
	intent := MediaDeleteIntent{MediaDeleteObject: MediaDeleteObject{MediaID: 1, Role: "original"}, Epoch: 5}
	err = repo.replayDelete(t.Context(), RefreshConfig{}, intent)
	if !errors.Is(err, sql.ErrNoRows) || state.commits != 0 || state.rollbacks != 2 ||
		!strings.Contains(state.sql, "lease_epoch=:epoch AND state='claimed' AND lease_until>"+dbUTC+" FOR UPDATE") ||
		len(state.args) != 3 || state.args[2].Value != intent.Epoch {
		t.Fatal("stale replay must not acknowledge or remove media")
	}
}

func TestMaintenanceWorkerPush(t *testing.T) {
	t.Setenv("NEKO_PUSH_WORKER", "0")
	if !errors.Is(RunPushWorker(t.Context(), true), errConfig) {
		t.Fatal("standalone push must require explicit opt-in")
	}
	names, err := maintenanceTasks("push")
	if err != nil {
		t.Fatal(err)
	}
	f := newPushFixture(t, http.StatusCreated, nil)
	plan, err := (OracleSessions{}).maintenancePlan(names, RefreshConfig{}, true, io.Discard, f.worker)
	if err != nil || runMaintenance(t.Context(), plan, true) != nil || f.hits.Load() != 1 {
		t.Fatal("push iteration did not deliver exactly once")
	}
	tele := newTelemetry(testMetricsToken)
	tele.push = f.worker
	w := testScrape(workerHandler(tele), "Bearer "+testMetricsToken)
	requireMetricLines(t, w.Body.String(), "push_delivery_sent_total 1", "push_delivery_outbox_backlog 0")
}

func TestMaintenanceWorkerMetrics(t *testing.T) {
	db := sql.OpenDB(testConnector{&driverState{queryRows: map[string]driver.Value{pendingExportsSQL: int64(3), deleteBacklogSQL: int64(7),
		"SELECT COUNT(*) FROM n_push_delivery_outbox WHERE status IN ('pending','claimed')": int64(9)}}})
	defer db.Close()
	tele := newTelemetry(testMetricsToken)
	tele.oracle = db
	worker := workerHandler(tele)
	health := func() int {
		w := httptest.NewRecorder()
		worker.ServeHTTP(w, httptest.NewRequest("GET", "/healthz", nil))
		return w.Code
	}
	maintenanceStats.heartbeat.Store(0)
	if health() != 503 {
		t.Fatal("stale heartbeat")
	}
	ctx, cancel := context.WithTimeout(t.Context(), time.Second)
	defer cancel()
	done := make(chan struct{})
	go func() { defer close(done); workerHeartbeat(ctx, time.Millisecond) }()
	for maintenanceStats.heartbeat.Load() == 0 && ctx.Err() == nil {
		time.Sleep(time.Millisecond)
	}
	cancel()
	<-done
	if health() != 200 {
		t.Fatal("missing heartbeat")
	}
	api := NewHandlerWithConfig(nil, OracleSessions{db}, CorsPolicy{}, RefreshConfig{metricsToken: testMetricsToken})
	for _, handler := range []http.Handler{worker, api} {
		if testScrape(handler).Code != 401 {
			t.Fatal("unauthenticated scrape")
		}
		w := testScrape(handler, "Bearer "+testMetricsToken)
		if w.Code != 200 {
			t.Fatalf("scrape: %d", w.Code)
		}
		requireMetricLines(t, w.Body.String(), "export_jobs_pending 3", "media_delete_outbox_backlog 7",
			"push_delivery_outbox_backlog 9", "push_delivery_sent_total 0", "push_delivery_retried_total 0",
			"push_delivery_gone_cleaned_total 0", "push_delivery_dead_total 0", `push_delivery_dropped_total{reason="unconfigured"} 0`,
			`push_delivery_dropped_total{reason="other"} 0`,
			fmt.Sprintf("export_jobs_failed_total %d", maintenanceStats.failed.Load()),
			fmt.Sprintf("multipart_expired_cleaned_total %d", maintenanceStats.cleaned.Load()),
			fmt.Sprintf("worker_heartbeat_timestamp_seconds %d", maintenanceStats.heartbeat.Load()))
		if handler == worker {
			_, samples, found := strings.Cut(w.Body.String(), "# TYPE export_jobs_pending gauge\n")
			if !found {
				t.Fatal("missing queue depth gauge")
			}
			t.Log("\n" + samples)
		}
	}
}

type uploadExpiryConnector struct{ testConnector }
type uploadExpiryConn struct{ *testConn }

func (c uploadExpiryConnector) Connect(context.Context) (driver.Conn, error) {
	return &uploadExpiryConn{&testConn{c.state}}, nil
}

func (c *uploadExpiryConn) QueryContext(_ context.Context, q string, args []driver.NamedValue) (driver.Rows, error) {
	if !strings.Contains(q, "FOR UPDATE SKIP LOCKED") {
		return nil, errors.New("unlocked expiry")
	}
	if c.state.fail == "locked" {
		return &queueRows{width: 7}, nil
	}
	id := args[0].Value.(string)
	return &queueRows{7, [][]driver.Value{{id, int64(42), int64(80), "media-eu.1", "temp/b13/v1/42/80/" + id + "/source", "provider", "expired"}}}, nil
}

func TestMultipartExpiryCountsOnlyCommittedRemoval(t *testing.T) {
	srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		if r.Method != "DELETE" {
			t.Error("unexpected provider request")
		}
		w.WriteHeader(204)
	}))
	defer srv.Close()
	endpoint, _ := url.Parse(srv.URL)
	cfg := LocalStorageConfig{storeID: "media-eu.1", s3: &s3Storage{endpoint: *endpoint, bucket: "bucket", region: "us-east-1"}}
	for _, fail := range []string{"locked", "commit", "execute", ""} {
		before := maintenanceStats.cleaned.Load()
		db := sql.OpenDB(uploadExpiryConnector{testConnector{&driverState{fail: fail}}})
		err := (OracleSessions{db}).expireOneUpload(t.Context(), cfg, "00000000-0000-4000-8000-000000000001")
		db.Close()
		if (err != nil) != (fail == "commit" || fail == "execute") || (maintenanceStats.cleaned.Load() == before+1) != (fail == "") {
			t.Fatalf("%s: %v", fail, err)
		}
	}
}
