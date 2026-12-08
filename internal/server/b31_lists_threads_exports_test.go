package server

import (
	"archive/zip"
	"bytes"
	"encoding/json"
	"fmt"
	"net/http/httptest"
	"strings"
	"testing"
	"time"
)

func TestB31ThreadsListsAndExportsHTTP(t *testing.T) {
	t.Setenv("GO_B31_ENABLE", "1")
	codec, tokens := fixture(t)
	handler := NewHandler(codec, store(), CorsPolicy{})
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
	if err != nil || len(zr.File) != 3 {
		t.Fatalf("expected 3 zip entries, got %v %v", err, zr)
	}
}

func TestB31ListPrivateBlockAndExportStateInvariants(t *testing.T) {
	s := newB31SocialState()
	s.blockedPairs["1:99"] = true

	base := time.Date(2026, 12, 1, 0, 0, 0, 0, time.UTC)
	_, code, _ := s.createExportJob(1, "json", true, base)
	if code != 0 {
		t.Fatalf("unexpected code %d", code)
	}
	_, dupCode, _ := s.createExportJob(1, "zip", false, base)
	if dupCode != 40901 {
		t.Fatalf("expected 40901 concurrent export, got %d", dupCode)
	}
	jobReady, _, _ := s.createExportJob(2, "zip", false, base)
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
