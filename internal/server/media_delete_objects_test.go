package server

import (
	"context"
	"net/http"
	"net/http/httptest"
	"net/url"
	"os"
	"testing"
)

func TestDeleteLocalGenerationUnderFence(t *testing.T) {
	root, err := os.OpenRoot(t.TempDir())
	if err != nil {
		t.Fatal(err)
	}
	defer root.Close()
	if err := root.Mkdir("posts", 0700); err != nil {
		t.Fatal(err)
	}
	const key = "posts/fixture"
	if err := root.WriteFile(key, []byte("replacement"), 0600); err != nil {
		t.Fatal(err)
	}
	intent := MediaDeleteIntent{MediaDeleteObject: MediaDeleteObject{StoreKind: "local", Key: key}, MediaDeleteIdentity: MediaDeleteIdentity{Kind: "fenced-sha256", Value: bytesDigest([]byte("original"))}}
	for _, want := range []MediaDeleteDecision{DeleteShared, DeleteRemoved, DeleteAbsent} {
		if want == DeleteRemoved {
			intent.Value = bytesDigest([]byte("replacement"))
		}
		got, err := removeIntentObject(context.Background(), LocalStorageConfig{}, root, intent)
		if err != nil || got != want {
			t.Fatalf("%s: %s %v", want, got, err)
		}
	}
}

func TestDeleteS3RecordedGenerationOnly(t *testing.T) {
	for _, tc := range []struct {
		name, current            string
		currentStatus, oldStatus int
		want                     MediaDeleteDecision
		deletes                  int
	}{
		{"same", "v1", 200, 200, DeleteRemoved, 1},
		{"replacement", "v2", 200, 200, DeleteShared, 0},
		{"hidden retained", "", 404, 200, DeleteShared, 0},
		{"observed absent", "", 404, 404, DeleteAbsent, 0},
	} {
		t.Run(tc.name, func(t *testing.T) {
			count := 0
			srv := httptest.NewServer(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
				version := r.URL.Query().Get("versionId")
				switch r.Method {
				case "HEAD":
					if version == "v1" {
						w.WriteHeader(tc.oldStatus)
						return
					}
					w.Header().Set("ETag", `"fixture"`)
					w.Header().Set("x-amz-version-id", tc.current)
					w.WriteHeader(tc.currentStatus)
				case "DELETE":
					count++
					if version != "v1" || r.Header.Get("If-Match") != `"fixture"` {
						t.Error("unfenced S3 deletion")
					}
					w.Header().Set("x-amz-version-id", "v1")
					w.WriteHeader(204)
				default:
					t.Errorf("unexpected method %s", r.Method)
				}
			}))
			defer srv.Close()
			endpoint, _ := url.Parse(srv.URL)
			s := s3Storage{endpoint: *endpoint, bucket: "bucket", region: "us-east-1"}
			i := MediaDeleteIntent{MediaDeleteObject: MediaDeleteObject{StoreKind: "s3", Key: "posts/fixture"}, MediaDeleteIdentity: MediaDeleteIdentity{Kind: "s3-version", Value: "v1"}}
			got, err := removeS3Intent(context.Background(), &s, i)
			if got != tc.want || count != tc.deletes || err != nil {
				t.Fatal(got, count, err)
			}
		})
	}
}

func TestOrdinaryDeleteNeedsAttestedBinding(t *testing.T) {
	for _, cfg := range []LocalStorageConfig{{}, {localStoreID: " changed"}, {localStoreID: "volume-1"}, {provider: "s3", s3: &s3Storage{}, storeID: "bucket-1"}} {
		err := enqueueMediaDelete(context.Background(), nil, cfg, StorageURLPolicy{}, 10, 41, "posts/fixture", "/storage/posts/fixture", "", "")
		if err != errMediaSchema {
			t.Fatal("owned key accepted without adapter", err)
		}
	}
	if err := enqueueMediaDelete(context.Background(), nil, LocalStorageConfig{}, StorageURLPolicy{}, 10, 41, "", "https://external.invalid/file", "", ""); err != nil {
		t.Fatal(err)
	}
}
