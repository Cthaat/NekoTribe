package server

import (
	"context"
	"io"
	"net/http"
	"net/http/httptest"
	"net/url"
	"strings"
	"testing"
)

func TestMultipartQuarantineInventoryPrecedesComplete(t *testing.T) {
	u := uploadSession{ID: "00000000-0000-4000-8000-000000000001", Owner: 42, MediaID: 80, Store: "media-eu.1", Scope: "public", Size: 1, Provider: "provider"}
	u.Stage = "temp/" + u.stem() + "/source"
	p := []partReceipt{{1, "\"original\""}}
	for _, tc := range []struct {
		name, inventory, completion string
		status, posts               int
	}{
		{"stale", `<Part><PartNumber>1</PartNumber><ETag>"stale"</ETag><Size>1</Size></Part>`, "", 409, 0},
		{"short", `<Part><PartNumber>1</PartNumber><ETag>"original"</ETag><Size>0</Size></Part>`, "", 409, 0},
		{"embedded", `<Part><PartNumber>1</PartNumber><ETag>"original"</ETag><Size>1</Size></Part>`, `<Error><Code>InvalidPart</Code></Error>`, 409, 1},
	} {
		t.Run(tc.name, func(t *testing.T) {
			posts := 0
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				if r.URL.Path != "/bucket/"+u.Stage || r.URL.Query().Get("uploadId") != u.Provider {
					t.Error("wrong storage identity")
				}
				if r.Method == "GET" {
					io.WriteString(w, "<ListPartsResult><Key>"+u.Stage+"</Key><Bucket>bucket</Bucket><UploadId>provider</UploadId>"+tc.inventory+"</ListPartsResult>")
					return
				}
				posts++
				io.WriteString(w, tc.completion)
			}))
			defer srv.Close()
			endpoint, _ := url.Parse(srv.URL)
			s := s3Storage{endpoint: *endpoint, bucket: "bucket", region: "us-east-1"}
			err := s.assemble(context.Background(), u, p)
			if err == nil || claimStatus(err) != tc.status || posts != tc.posts {
				t.Fatal(err, posts)
			}
		})
	}
}
func TestMultipartBindingMatchesAllPersistentIDs(t *testing.T) {
	u := uploadSession{ID: "00000000-0000-4000-8000-000000000001", Owner: 42, MediaID: 80, Store: "media-eu.1", Scope: "chat"}
	u.Stage = "temp/" + u.stem() + "/source"
	cfg := LocalStorageConfig{s3: &s3Storage{}, storeID: u.Store}
	if !u.validStore(cfg) || u.finalKey() != "private/chat/b13/v1/42/80/"+u.ID+"/original" {
		t.Fatal("fixed identity")
	}
	if _, ok := parsePublishedKey(strings.Replace(u.finalKey(), "original", "thumb.jpg", 1)); ok {
		t.Fatal("private preview")
	}
	cfg.storeID += " "
	if u.validStore(cfg) {
		t.Fatal("store normalization")
	}
	cfg.storeID = u.Store
	u.Stage += "/other"
	if u.validStore(cfg) {
		t.Fatal("unexpected staging key")
	}
}
