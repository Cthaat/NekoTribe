package server

import (
	"archive/zip"
	"bytes"
	"context"
	"database/sql"
	"encoding/json"
	"fmt"
	"io"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func TestB31ThreadsListsAndExportsHTTP(t *testing.T) {
	t.Setenv("GO_B31_ENABLE", "1")
	codec, tokens := fixture(t)
	handler := NewHandler(codec, &accountResourceFixture{store()}, CorsPolicy{})
	auth := "Bearer " + tokens["access-hs256"]

	// Thread > 25 fails 422
	items26 := make([]string, 26)
	for i := range items26 {
		items26[i] = "post item"
	}
	raw26, _ := json.Marshal(map[string]interface{}{"items": items26})
	req26 := httptest.NewRequest("POST", "/api/v2/posts/threads", bytes.NewReader(raw26))
	req26.Header.Set("Authorization", auth)
	w26 := httptest.NewRecorder()
	handler.ServeHTTP(w26, req26)
	if w26.Code != 422 {
		t.Fatalf("expected 422 for 26 thread posts, got %d", w26.Code)
	}

	// Create 3-post thread & read back
	reqT := httptest.NewRequest("POST", "/api/v2/posts/threads", strings.NewReader(`{"items":["p1","p2","p3"]}`))
	reqT.Header.Set("Authorization", auth)
	wT := httptest.NewRecorder()
	handler.ServeHTTP(wT, reqT)
	if wT.Code != 200 {
		t.Fatalf("thread create failed: %d %s", wT.Code, wT.Body.String())
	}

	// Lists: create 20 (first private), 21st -> 422
	for i := 0; i < 20; i++ {
		vis := "public"
		if i == 0 {
			vis = "private"
		}
		body := fmt.Sprintf(`{"name":"List %d","visibility":%q}`, i, vis)
		reqL := httptest.NewRequest("POST", "/api/v2/lists", strings.NewReader(body))
		reqL.Header.Set("Authorization", auth)
		wL := httptest.NewRecorder()
		handler.ServeHTTP(wL, reqL)
		if wL.Code != 200 {
			t.Fatalf("list %d create failed: %d", i, wL.Code)
		}
	}
	req21 := httptest.NewRequest("POST", "/api/v2/lists", strings.NewReader(`{"name":"List 21"}`))
	req21.Header.Set("Authorization", auth)
	w21 := httptest.NewRecorder()
	handler.ServeHTTP(w21, req21)
	if w21.Code != 422 {
		t.Fatalf("expected 422 on 21st list, got %d", w21.Code)
	}

	// Async export zip + download PKZIP verification
	reqExp := httptest.NewRequest("POST", "/api/v2/account/exports", strings.NewReader(`{"format":"zip"}`))
	reqExp.Header.Set("Authorization", auth)
	wExp := httptest.NewRecorder()
	handler.ServeHTTP(wExp, reqExp)
	if wExp.Code != 200 {
		t.Fatalf("export create failed: %d %s", wExp.Code, wExp.Body.String())
	}
	var expResp struct {
		Data struct {
			ID string `json:"id"`
		} `json:"data"`
	}
	_ = json.Unmarshal(wExp.Body.Bytes(), &expResp)

	reqDl := httptest.NewRequest("GET", "/api/v2/account/exports/"+expResp.Data.ID+"/download", nil)
	reqDl.Header.Set("Authorization", auth)
	wDl := httptest.NewRecorder()
	handler.ServeHTTP(wDl, reqDl)
	if wDl.Code != 200 || !strings.Contains(wDl.Header().Get("Content-Type"), "application/zip") {
		t.Fatalf("export zip download failed: %d %s", wDl.Code, wDl.Header().Get("Content-Type"))
	}
	zr, err := zip.NewReader(bytes.NewReader(wDl.Body.Bytes()), int64(wDl.Body.Len()))
	if err != nil || len(zr.File) != 4 {
		t.Fatalf("expected 4 zip entries, got %v %v", err, zr)
	}
	entries := make(map[string]string)
	for _, file := range zr.File {
		reader, err := file.Open()
		if err != nil {
			t.Fatal(err)
		}
		raw, err := io.ReadAll(reader)
		reader.Close()
		if err != nil || !json.Valid(raw) {
			t.Fatalf("unreadable %s: %v", file.Name, err)
		}
		entries[file.Name] = string(raw)
	}
	if !strings.Contains(entries["posts.json"], "post content") || !strings.Contains(entries["bookmarks.json"], `"post_id":4`) ||
		!strings.Contains(entries["profile.json"], `"userId":42`) || !strings.Contains(entries["manifest.json"], `"postsCount":1`) {
		t.Fatal("archive does not contain the authenticated account snapshot")
	}
}

func TestB31ListPrivateBlockAndExportStateInvariants(t *testing.T) {
	s := newB31SocialState()
	s.blockedPairs["1:99"] = true

	base := time.Date(2026, 12, 1, 0, 0, 0, 0, time.UTC)
	_, code, _ := s.createExportJob(1, "json", true, base, accountExport{Posts: []exportPost{}, Bookmarks: []exportBookmark{}})
	if code != 0 {
		t.Fatalf("unexpected code %d", code)
	}
	_, dupCode, _ := s.createExportJob(1, "zip", false, base, accountExport{Posts: []exportPost{}, Bookmarks: []exportBookmark{}})
	if dupCode != 40901 {
		t.Fatalf("expected 40901 concurrent export, got %d", dupCode)
	}
	jobReady, _, _ := s.createExportJob(2, "zip", false, base, accountExport{Posts: []exportPost{}, Bookmarks: []exportBookmark{}})
	s.mu.Lock()
	s.expireExportIfNeeded(s.exports[jobReady.ID], base.Add(24*time.Hour))
	statusAfter := s.exports[jobReady.ID].Status
	s.mu.Unlock()
	if statusAfter != "expired" {
		t.Fatalf("expected expired status at 24h, got %s", statusAfter)
	}
	if !s.isBlockedPair(99, 1) {
		t.Fatal("expected bidirectional block match")
	}
}

type unavailableB31Repository struct{ *accountResourceFixture }

func (*unavailableB31Repository) b31OracleDB() *sql.DB { return nil }

type failedSnapshotRepository struct{ *accountResourceFixture }

func (*failedSnapshotRepository) AccountExport(context.Context, int64) (accountExport, error) {
	return accountExport{}, errSessionStore
}

func TestB31ExportFailuresCannotPublishReady(t *testing.T) {
	t.Setenv("GO_B31_ENABLE", "1")
	codec, tokens := fixture(t)
	for _, repo := range []SessionRepository{
		&failedSnapshotRepository{&accountResourceFixture{store()}},
		&unavailableB31Repository{&accountResourceFixture{store()}},
	} {
		handler := NewHandler(codec, repo, CorsPolicy{})
		req := httptest.NewRequest("POST", "/api/v2/account/exports", strings.NewReader(`{"format":"json"}`))
		req.Header.Set("Authorization", "Bearer "+tokens["access-hs256"])
		w := httptest.NewRecorder()
		handler.ServeHTTP(w, req)
		if w.Code != 503 || w.Header().Get("Cache-Control") != "private, no-store" || strings.Contains(w.Body.String(), "ready") {
			t.Fatalf("expected private storage error, got %d: %s", w.Code, w.Body.String())
		}
	}
}

func TestB31ExportEncodesOnlyCompleteSnapshots(t *testing.T) {
	data, err := (&accountResourceFixture{store()}).AccountExport(context.Background(), 42)
	if err != nil {
		t.Fatal(err)
	}
	for _, format := range []string{"json", "markdown", "zip"} {
		if _, _, err := b31BuildExportPayload(42, format, "now", accountExport{}); err == nil {
			t.Fatal("missing snapshot accepted")
		}
	}
	raw, _, err := b31BuildExportPayload(42, "json", "now", data)
	var result accountExport
	if err != nil || json.Unmarshal(raw, &result) != nil || len(result.Posts) != 1 || len(result.Bookmarks) != 1 ||
		result.Posts[0].PostID != 1 || result.Bookmarks[0].PostID != 4 {
		t.Fatal("JSON lost account data")
	}
	md, _, err := b31BuildExportPayload(42, "markdown", "now", data)
	if err != nil || !bytes.Contains(md, []byte("post content")) || !bytes.Contains(md, []byte("Post 4")) {
		t.Fatal("markdown lost account data")
	}
}

func TestB31ListTimelineCursor(t *testing.T) {
	key := "20261228010203123456789" + "1" + "0000000000000000042"
	if before, paged, ok := b31TimelineParams("", 7); !ok || paged != 0 || before <= key {
		t.Fatal("legacy first page")
	}
	if before, paged, ok := b31TimelineParams("pageMode=cursor", 7); !ok || paged != 1 || before <= key {
		t.Fatal("first cursor page")
	}
	posts := make([]b31TimelinePost, 51)
	posts[49] = b31TimelinePost{b31ThreadPost: b31ThreadPost{ID: 42}, Source: "thread"}
	posts[50] = b31TimelinePost{b31ThreadPost: b31ThreadPost{ID: 42}, Source: "post"}
	for _, count := range []int{0, 49, 50} {
		page := b31TimelineResult(7, posts[:count], key)
		if len(page.Items) != count || page.NextCursor != nil {
			t.Fatalf("unexpected cursor for %d rows", count)
		}
	}
	page := b31TimelineResult(7, posts, key)
	if len(page.Items) != 50 || page.NextCursor == nil || page.Items[49].Source != "thread" {
		t.Fatal("lost boundary member")
	}
	data, err := json.Marshal(page)
	if err != nil || !strings.Contains(string(data), `"id":42`) || strings.Contains(string(data), `"source":"post"`) {
		t.Fatal("unexpected timeline shape")
	}
	query := "pageMode=cursor&cursor=" + *page.NextCursor
	if before, paged, ok := b31TimelineParams(query, 7); !ok || paged != 1 || before != key {
		t.Fatal("cursor must resume after the 50th row")
	}
	for _, raw := range []string{
		"pageMode=offset", "cursor=" + *page.NextCursor, "pageMode=cursor&cursor=",
		query + "&cursor=bad", query + "&pageMode=cursor", query + "0",
		strings.Replace(query, "v1.7.", "v1.6.", 1),
		strings.Replace(query, key, key[:23]+"2"+key[24:], 1),
	} {
		if _, _, ok := b31TimelineParams(raw, 7); ok {
			t.Fatalf("accepted %q", raw)
		}
	}
}
