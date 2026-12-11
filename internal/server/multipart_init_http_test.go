package server

import (
	"context"
	"encoding/json"
	"net/http/httptest"
	"strings"
	"testing"
)

type multipartFixtureStore struct {
	*memorySessions
	prohibited bool
	readyErr   error
	calls      int
}

func (s *multipartFixtureStore) CheckMultipartSchema(context.Context, *schemaCatalog, bool) error {
	return s.readyErr
}
func (s *multipartFixtureStore) UploadActorAllowed(context.Context, int64) (bool, error) {
	return !s.prohibited, nil
}
func (s *multipartFixtureStore) ReserveMedia(context.Context) (int64, error) {
	s.calls++
	return 12, nil
}
func (s *multipartFixtureStore) InsertUpload(context.Context, uploadSession) (bool, error) {
	s.calls++
	return false, nil
}
func TestMultipartLocalPlanRoute(t *testing.T) {
	codec, tokens := fixture(t)
	for _, scope := range []string{"public", "chat", "post"} {
		repo := &multipartFixtureStore{memorySessions: store()}
		h := NewHandlerWithConfig(codec, repo, CorsPolicy{}, RefreshConfig{LocalStorage: LocalStorageConfig{mediaDraft: true, provider: "local"}})
		body := map[string]any{"access_scope": scope, "file_name": "a.png", "mime_type": "image/png", "file_size": 8, "sha256": strings.Repeat("a", 64)}
		for _, tc := range []struct {
			variant string
			status  int
		}{{"ok", 200}, {"unknown", 400}, {"prohibited", 403}, {"anonymous", 401}, {"schema", 503}} {
			if tc.variant == "unknown" {
				body["owner_id"] = 77
			} else {
				delete(body, "owner_id")
			}
			repo.prohibited = tc.variant == "prohibited"
			repo.readyErr = nil
			if tc.variant == "schema" {
				repo.readyErr = errMediaSchema
			}
			data, _ := json.Marshal(body)
			req := httptest.NewRequest("POST", "/api/v2/media/uploads/init", strings.NewReader(string(data)))
			req.Header.Set("Content-Type", "application/json")
			if tc.variant != "anonymous" {
				req.Header.Set("Authorization", "Bearer "+tokens["access-hs256"])
			}
			res := httptest.NewRecorder()
			h.ServeHTTP(res, req)
			if res.Code != tc.status || repo.calls != 0 {
				t.Fatal(scope, tc.variant, res.Code, repo.calls)
			}
			if res.Code == 200 {
				var out struct {
					Data struct {
						Path string `json:"upload_path"`
						Mode string
					}
				}
				if json.Unmarshal(res.Body.Bytes(), &out) != nil {
					t.Fatal("envelope")
				}
				path := "/api/v2/media"
				if scope != "public" {
					path += "/private"
				}
				if out.Data.Path != path || out.Data.Mode != "local" {
					t.Fatal(scope, out.Data)
				}
			}
		}
	}
}
