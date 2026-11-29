package server

import (
	"context"
	"net/http/httptest"
	"testing"
)

type httpSearchFixture struct {
	*rotationStore
	searchFixture
}

func (*httpSearchFixture) SaveSearch(context.Context, int64, string, string) error { return nil }
func (*httpSearchFixture) VisitSearchHistory(context.Context, int64, string, string, int, func(string, string, string)) error {
	return nil
}
func (*httpSearchFixture) DeleteSearchHistory(context.Context, int64, string, bool) (int64, error) {
	return 0, nil
}

func TestGlobalSearchHTTP(t *testing.T) {
	codec, tokens, actor, _ := refreshFixture(t, false)
	repo := &httpSearchFixture{actor, searchFixture{}}
	h := NewHandlerWithConfig(codec, repo, CorsPolicy{}, RefreshConfig{searchPreview: make([]byte, 32)})
	for _, tc := range []struct {
		method, path string
		auth         bool
		status       int
	}{
		{"GET", "search?q=cat", false, 200}, {"GET", "search?q=cat", true, 200},
		{"GET", "search/suggestions?q=cat", false, 200}, {"GET", "search/trending", false, 503},
		{"GET", "search?q=cat&q=dog", false, 400}, {"GET", "search?q=%ff", false, 400},
		{"GET", "users/me/search-history", false, 401}, {"GET", "users/me/search-history", true, 200},
		{"DELETE", "users/me/search-history?clear=true", true, 200}, {"DELETE", "users/me/search-history?user_id=7", true, 400},
	} {
		w := httptest.NewRecorder()
		r := httptest.NewRequest(tc.method, "/api/v2/"+tc.path, nil)
		if tc.auth {
			r.Header.Set("Authorization", "Bearer "+tokens["access-hs256"])
		}
		h.ServeHTTP(w, r)
		if w.Code != tc.status || w.Header().Get("Cache-Control") != "private, no-store" {
			t.Errorf("%s %s returned %d", tc.method, tc.path, w.Code)
		}
	}
}
