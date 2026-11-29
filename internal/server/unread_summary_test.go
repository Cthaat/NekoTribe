package server

import (
	"context"
	"database/sql"
	"encoding/json"
	"errors"
	"net/http/httptest"
	"strings"
	"testing"
)

type summaryRouteFixture struct {
	*memorySessions
	fail  error
	actor int64
}

func (f *summaryRouteFixture) readUnreadSummary(_ context.Context, viewer int64, _ string) (unreadSummary, error) {
	f.actor = viewer
	return unreadSummary{Notifications: 2, Mentions: 1, UpdatedAt: "2026-11-29T00:00:00.123Z"}, f.fail
}

func TestUnreadSummaryRoute(t *testing.T) {
	codec, tokens := fixture(t)
	for _, tc := range []struct {
		name, query, body   string
		enabled, credential bool
		fail                error
		status              int
	}{
		{"default", "", "", false, true, nil, 404},
		{"fresh", "", "", true, true, nil, 200},
		{"invalid identity", "", "", true, false, nil, 401},
		{"target selector", "?user_id=43", "", true, true, nil, 400},
		{"empty object", "", "{}", true, true, nil, 400},
		{"forbidden after touch", "", "", true, true, sql.ErrNoRows, 403},
		{"incomplete source", "", "", true, true, errors.New("private database diagnostic"), 503},
	} {
		t.Run(tc.name, func(t *testing.T) {
			repo := &summaryRouteFixture{memorySessions: store(), fail: tc.fail}
			handler := NewHandlerWithConfig(codec, repo, CorsPolicy{}, RefreshConfig{unreadSummary: tc.enabled, unreadPolicy: func() (string, error) { return "", nil }})
			r := httptest.NewRequest("GET", "/api/v2/sync/unread-summary"+tc.query, strings.NewReader(tc.body))
			if tc.credential {
				r.Header.Set("Authorization", "Bearer "+tokens["access-hs256"])
			}
			w := httptest.NewRecorder()
			handler.ServeHTTP(w, r)
			if w.Code != tc.status || strings.Contains(w.Body.String(), "private database diagnostic") {
				t.Fatalf("response %d: %s", w.Code, w.Body.String())
			}
			if !tc.enabled {
				return
			}
			if w.Header().Get("Cache-Control") != "private, no-store" {
				t.Fatal("private cache header missing")
			}
			var wire struct {
				Code, StatusCode int
				Data             json.RawMessage
			}
			if err := json.Unmarshal(w.Body.Bytes(), &wire); err != nil {
				t.Fatal(err)
			}
			if tc.status == 200 {
				var data unreadSummary
				if json.Unmarshal(wire.Data, &data) != nil || repo.actor != 42 || wire.Code != 200 || data.Notifications != 2 || data.Mentions != 1 {
					t.Fatal("invalid owner snapshot")
				}
			} else {
				var inner struct {
					Code    int
					Message string
				}
				if json.Unmarshal(wire.Data, &inner) != nil || wire.StatusCode != tc.status || inner.Code != tc.status*100+1 || inner.Message == "" {
					t.Fatal("invalid error envelope")
				}
			}
		})
	}
}
