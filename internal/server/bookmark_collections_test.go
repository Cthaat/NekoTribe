package server

import (
	"context"
	"encoding/json"
	"net/http/httptest"
	"strings"
	"testing"
)

type collectionRouteFixture struct {
	*memorySessions
	owner, id, post int64
	assign, remove  bool
	err             error
}

func (f *collectionRouteFixture) ListBookmarkCollections(_ context.Context, owner, post int64) ([]bookmarkCollection, error) {
	f.owner, f.post = owner, post
	return []bookmarkCollection{}, f.err
}
func (f *collectionRouteFixture) WriteBookmarkCollection(_ context.Context, owner, id int64, _ map[string]any, remove bool) (*bookmarkCollection, error) {
	f.owner, f.id, f.remove = owner, id, remove
	if remove {
		return nil, f.err
	}
	return &bookmarkCollection{ID: 20}, f.err
}
func (f *collectionRouteFixture) SetBookmarkCollectionItem(_ context.Context, owner, id, post int64, assign bool) error {
	f.owner, f.id, f.post, f.assign = owner, id, post, assign
	return f.err
}

func TestBookmarkCollectionRoutesAndPrivateEnvelope(t *testing.T) {
	codec, tokens := fixture(t)
	const item = "/api/v2/posts/7/bookmark-collections/20"
	for _, tc := range []struct {
		method, path, body  string
		disabled, anonymous bool
		err                 error
		status, code        int
		id, post            int64
	}{
		{"GET", bookmarkCollectionsPath, "", false, false, nil, 200, 200, 0, 0},
		{"GET", bookmarkCollectionsPath + "?post_id=7", "", false, false, nil, 200, 200, 0, 7},
		{"POST", bookmarkCollectionsPath, `{"name":" later "}`, false, false, nil, 200, 200, 0, 0},
		{"PATCH", bookmarkCollectionsPath + "/20", `{"description":null}`, false, false, nil, 200, 200, 20, 0},
		{"DELETE", bookmarkCollectionsPath + "/20", "", false, false, nil, 200, 200, 20, 0},
		{"PUT", item, "", false, false, nil, 200, 200, 20, 7},
		{"DELETE", item, "", false, false, nil, 200, 200, 20, 7},
		{"DELETE", item, "", false, false, errBookmarkMissing, 404, 40401, 20, 7},
		{"GET", bookmarkCollectionsPath, "", false, false, errBookmarkSchema, 503, 50301, 0, 0},
		{"GET", bookmarkCollectionsPath, "", false, true, nil, 401, 40101, 0, 0},
		{"GET", bookmarkCollectionsPath, "", true, false, nil, 404, 40401, 0, 0},
		{"GET", bookmarkCollectionsPath + "?post_id=7&post_id=8", "", false, false, nil, 400, 40001, 0, 0},
		{"PATCH", bookmarkCollectionsPath + "/invalid", `{"name":"later"}`, false, false, nil, 400, 40001, 0, 0},
	} {
		t.Run(tc.method+" "+tc.path, func(t *testing.T) {
			repo := &collectionRouteFixture{memorySessions: store(), err: tc.err}
			handler := NewHandlerWithConfig(codec, repo, CorsPolicy{}, RefreshConfig{bookmarkCollections: !tc.disabled})
			request := httptest.NewRequest(tc.method, tc.path, strings.NewReader(tc.body))
			if !tc.anonymous {
				request.Header.Set("Authorization", "Bearer "+tokens["access-hs256"])
			}
			res := httptest.NewRecorder()
			handler.ServeHTTP(res, request)
			var response map[string]any
			if json.Unmarshal(res.Body.Bytes(), &response) != nil || res.Code != tc.status || res.Header().Get("Cache-Control") != "private, no-store" {
				t.Fatal(res.Code, res.Header(), res.Body.String())
			}
			if tc.status >= 400 && !tc.disabled {
				nested, ok := response["data"].(map[string]any)
				if response["error"] != true || !ok || nested["code"] != float64(tc.code) {
					t.Fatal(response)
				}
			} else if !tc.disabled && (response["code"] != float64(tc.code) || response["meta"] != nil) {
				t.Fatal(response)
			}
			if repo.id != tc.id || repo.post != tc.post ||
				(repo.owner != 42 && (tc.status == 200 || repo.owner != 0)) {
				t.Fatal(repo)
			}
			if tc.path == item && tc.status == 200 {
				data := response["data"].(map[string]any)
				_, saved := data["is_bookmarked"]
				if data["in_collection"] != (tc.method == "PUT") || saved != (tc.method == "PUT") {
					t.Fatal(data)
				}
			}
		})
	}
}
