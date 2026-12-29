package server

import (
	"context"
	"database/sql"
	"net/http/httptest"
	"strings"
	"sync"
	"testing"
	"time"
)

func TestB31ExportRetryLimit(t *testing.T) {
	for value, want := range map[string]int{"": 5, "0": 5, "-1": 5, "NaN": 5, "2147483648": 5, "1": 1, "17": 17} {
		t.Setenv("NEKO_B31_EXPORT_MAX_ATTEMPTS", value)
		if got := exportMaxAttempts(); got != want {
			t.Fatalf("attempts %q = %d", value, got)
		}
	}
	t.Setenv("NEKO_B31_EXPORT_MAX_ATTEMPTS", "2")
	for _, failure := range []string{"snapshot", "running", "build", "ready"} {
		conn, f := exportWorkerFixture(t, failure)
		before := maintenanceStats.failed.Load()
		for i, want := range []string{"pending", "failed", "skipped"} {
			status, err := processExport(t.Context(), conn, "q1-test")
			code := "EXPORT_FAILED"
			if i == 0 {
				code = ""
			}
			if status != want || f.attempts != int64(min(i+1, 2)) || f.commits != min(i+1, 2) || f.body != "" ||
				f.code != code || (i < 2 && (err == nil || err.Error() != "EXPORT_FAILED")) || (i == 2 && err != nil) ||
				maintenanceStats.failed.Load() != before+uint64(min(i, 1)) {
				t.Fatalf("%s attempt %d: %s, %v, %d writes, code %s", failure, i, status, err, f.commits, f.code)
			}
		}
	}
	if strings.Contains(exportPage, "'failed'") {
		t.Fatal("failed jobs must never be scanned")
	}
}

func TestB31ExportFailureRequiresCommit(t *testing.T) {
	t.Setenv("NEKO_B31_EXPORT_MAX_ATTEMPTS", "1")
	for _, failure := range []string{"failed", "commit"} {
		conn, f := exportWorkerFixture(t, failure)
		tx, err := conn.BeginTx(t.Context(), nil)
		if err != nil {
			t.Fatal(err)
		}
		before := maintenanceStats.failed.Load()
		f.job = "q1-test"
		state, err := recordExportFailure(t.Context(), tx, sql.Named("job_id", f.job), sql.Named("user_id", 42), 0)
		_ = tx.Rollback()
		if state != "" || err == nil || before != maintenanceStats.failed.Load() || failure == "failed" && f.rollbacks != 1 || failure == "commit" && f.commits != 1 {
			t.Fatalf("uncommitted terminal state for %s", failure)
		}
	}
}

func TestB31ExportConcurrentClaims(t *testing.T) {
	first, a := exportWorkerFixture(t, "")
	second, b := exportWorkerFixture(t, "")
	a.lease = &sync.Mutex{}
	b.lease = a.lease
	a.claimed, a.release = make(chan struct{}), make(chan struct{})
	done := make(chan string, 1)
	go func() {
		status, _ := processExport(t.Context(), first, "q1-test")
		done <- status
	}()
	select {
	case <-a.claimed:
	case <-time.After(3 * time.Second):
		t.Fatal("claim timed out")
	}
	status, err := processExport(t.Context(), second, "q1-test")
	close(a.release)
	if <-done != "ready" || err != nil || status != "skipped" || a.commits != 1 || b.commits != 0 || b.ownerRead != 0 {
		t.Fatal("expected exactly one committed artifact")
	}
	a.lease.Unlock()
}

func TestB31ExportStopAfterInFlightJob(t *testing.T) {
	conn, f := exportWorkerFixture(t, "")
	f.claimed, f.release = make(chan struct{}), make(chan struct{})
	ctx, cancel := context.WithCancel(t.Context())
	defer cancel()
	done := make(chan exportBatch, 1)
	go func() {
		batch, _, _ := workExportPage(ctx, conn, "q1-")
		done <- batch
	}()
	select {
	case <-f.claimed:
	case <-time.After(3 * time.Second):
		t.Fatal("first claim timed out")
	}
	cancel()
	close(f.release)
	if batch := <-done; batch.Ready != 1 || f.commits != 1 || f.job != "q1-first" {
		t.Fatalf("unexpected shutdown batch %+v", batch)
	}
}

func TestB31ExportFailedHTTP(t *testing.T) {
	t.Setenv("GO_B31_ENABLE", "1")
	t.Setenv("NEKO_B31_EXPORT_QUEUE", "1")
	codec, tokens := fixture(t)
	repo := &accountResourceFixture{store()}
	conn, f := exportWorkerFixture(t, "")
	f.state, f.code = "failed", "EXPORT_FAILED"
	request := func(method, id string) *httptest.ResponseRecorder {
		r := httptest.NewRequest(method, "/api/v2/account/exports/"+id, strings.NewReader(`{"format":"json"}`))
		r.Header.Set("Authorization", "Bearer "+tokens["access-hs256"])
		w := httptest.NewRecorder()
		switch {
		case method == "POST":
			b31OracleCreateExport(w, r, codec, repo, conn)
		case strings.HasSuffix(id, "/download"):
			b31OracleDownloadExport(w, r, codec, repo, conn, "q1-test")
		default:
			b31OracleGetExport(w, r, codec, repo, conn, id)
		}
		return w
	}
	for _, id := range []string{"latest", "q1-test"} {
		w := request("GET", id)
		if w.Code != 200 || !strings.Contains(w.Body.String(), `"status":"failed"`) ||
			!strings.Contains(w.Body.String(), `"errorCode":"EXPORT_FAILED"`) ||
			!strings.Contains(w.Body.String(), `"failedAt":"`+queueStamp+`"`) {
			t.Fatalf("%s: %d %s", id, w.Code, w.Body.String())
		}
	}
	for _, code := range []string{"", "export_failed", " EXPORT_FAILED", "EXPORT_SNAPSHOT_ERROR", "ACCOUNT_INACTIVE", "ORA-00942 SELECT private"} {
		f.code = code
		if w := request("GET", "latest"); w.Code != 200 || strings.Contains(w.Body.String(), "ORA-") || !strings.Contains(w.Body.String(), `"errorCode":null`) {
			t.Fatalf("leaked unsafe code: %s", w.Body.String())
		}
	}
	for _, state := range []string{"pending", "running", "ready", "expired"} {
		f.state, f.code = state, "EXPORT_FAILED"
		if w := request("GET", "q1-test"); w.Code != 200 || !strings.Contains(w.Body.String(), `"errorCode":null`) || !strings.Contains(w.Body.String(), `"failedAt":null`) {
			t.Fatalf("unexpected failure fields: %s", w.Body.String())
		}
	}
	if w := request("GET", "q1-test/download"); w.Code != 409 || !strings.Contains(w.Body.String(), "40901") {
		t.Fatalf("download: %d %s", w.Code, w.Body.String())
	}
	if w := request("POST", ""); w.Code != 200 || !strings.Contains(w.Body.String(), `"status":"pending"`) ||
		!strings.Contains(w.Body.String(), `"failedAt":null`) || !strings.Contains(w.Body.String(), `"errorCode":null`) {
		t.Fatalf("recreate: %d %s", w.Code, w.Body.String())
	}
}

func TestB31ExportLatestPriority(t *testing.T) {
	s := newB31SocialState()
	now := time.Now()
	for i, state := range []string{"running", "ready", "failed", "expired", "pending"} {
		job := &b31ExportJob{ID: state, UserID: 42, Status: state, expiresAtTime: now.Add(time.Duration(i+1) * time.Hour)}
		s.exports[state] = job
	}
	s.exports["pending"].UserID = 7
	if s.latestExport(42, now).Status != "running" {
		t.Fatal("must prioritize active job")
	}
	s.exports["running"].expiresAtTime = now
	if s.latestExport(42, now).Status != "failed" || s.latestExport(42, now.Add(3*time.Hour)) != nil {
		t.Fatal("must select latest unexpired result")
	}
	if !strings.Contains(latestAccountExportSQL, "'ready','failed'") || !strings.Contains(latestAccountExportSQL, "CASE WHEN status IN ('pending','running') THEN 0 ELSE 1 END, created_at DESC") {
		t.Fatal("Oracle latest priority changed")
	}
	if _, code, _ := s.createExportJob(42, "json", true, now, accountExport{}); code != 0 {
		t.Fatalf("recreate after failed returned %d", code)
	}
}
