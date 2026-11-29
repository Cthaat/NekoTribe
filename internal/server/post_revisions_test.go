package server

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"os"
	"path/filepath"
	"strings"
	"testing"
)

type revisionRouteFixture struct {
	*memorySessions
	actor, id, limit, before int64
	items                    []postRevision
	err                      error
}

func (f *revisionRouteFixture) ReadPostRevisions(_ context.Context, actor, id, limit, before int64, _ moderationPolicy) ([]postRevision, error) {
	f.actor, f.id, f.limit, f.before = actor, id, limit, before
	return f.items, f.err
}

func TestPostRevisionsRouteAndContinuation(t *testing.T) {
	codec, tokens := fixture(t)
	for _, tc := range []struct {
		name, query  string
		err          error
		anonymous    bool
		status, code int
	}{
		{"page", "?limit=1&before_revision_no=4", nil, false, 200, 200},
		{"invalid", "?limit=01", nil, false, 400, 40001},
		{"repeated", "?before_revision_no=4&%62efore_revision_no=3", nil, false, 400, 40001},
		{"unknown", "?cached=true", nil, false, 400, 40001},
		{"limit", "?limit=51", nil, false, 400, 40001},
		{"unauthenticated", "", nil, true, 401, 40101},
		{"no current scope", "?before_revision_no=3", errPostReferenceUnavailable, false, 404, 40401},
		{"schema", "", errPostRevisionsUnavailable, false, 503, 50301},
	} {
		t.Run(tc.name, func(t *testing.T) {
			repo := &revisionRouteFixture{memorySessions: store(), err: tc.err, items: []postRevision{{Number: 3}, {Number: 2}}}
			h := NewHandlerWithConfig(codec, repo, CorsPolicy{}, RefreshConfig{postRevisions: postRevisionsConfig{enabled: true}})
			req := httptest.NewRequest(http.MethodGet, "/api/v2/posts/7/revisions"+tc.query, nil)
			if !tc.anonymous {
				req.Header.Set("Authorization", "Bearer "+tokens["access-hs256"])
			}
			w := httptest.NewRecorder()
			h.ServeHTTP(w, req)
			var value map[string]any
			if w.Code != tc.status || w.Header().Get("Cache-Control") != "private, no-store" || json.Unmarshal(w.Body.Bytes(), &value) != nil {
				t.Fatal(w.Code, w.Body.String())
			}
			if w.Code != 200 {
				data, ok := value["data"].(map[string]any)
				if !ok || data["code"] != float64(tc.code) || data["data"] != nil {
					t.Fatal(value)
				}
				return
			}
			items := value["data"].([]any)
			meta := value["meta"].(map[string]any)
			if len(items) != 1 || meta["has_next"] != true || meta["next_before_revision_no"] != float64(3) ||
				repo.actor != 42 || repo.id != 7 || repo.limit != 1 || repo.before != 4 {
				t.Fatal(value, repo)
			}
		})
	}
}

func TestPostRevisionsSQLUsesCurrentOrdinaryPostAndUTCWindow(t *testing.T) {
	if !strings.Contains(postRevisionReaderSQL, "fn_can_view_post") || !strings.Contains(postRevisionScopeSQL, "assigned_to=:user_id") ||
		!strings.Contains(postRevisionReaderSQL, "v.post_type='post'") || strings.Contains(postRevisionReaderSQL, "n_group_posts") ||
		!strings.Contains(readPostRevisionsSQL, "revision_no<:before_no") ||
		!strings.Contains(readPostRevisionsSQL, "archived_at>TO_TIMESTAMP(:snapshot_utc") ||
		!strings.Contains(readPostRevisionsSQL, "revision_no DESC") {
		t.Fatal("history authority or cursor predicate missing")
	}
}

func TestPostRevisionReviewerRosterUsesCurrentPlatformSubset(t *testing.T) {
	path := filepath.Join(t.TempDir(), "reviewers")
	ceiling := conversationPolicy("true", "reviewer,other")
	for _, tc := range []struct {
		file string
		want bool
	}{
		{" REVIEWER ", true},
		{"other", false},
		{"reviewer,unknown", false},
		{"reviewer\x00", false},
		{strings.Repeat("a", (1<<16)+1), false},
	} {
		if err := os.WriteFile(path, []byte(tc.file), 0600); err != nil {
			t.Fatal(err)
		}
		policy := currentPostRevisionReviewers(path, ceiling)
		if policy.AllowAll || policy.Accounts["reviewer"] != tc.want || policy.Accounts["unknown"] {
			t.Fatal(tc.want, policy)
		}
	}
	if err := os.Remove(path); err != nil {
		t.Fatal(err)
	}
	if policy := currentPostRevisionReviewers(path, ceiling); policy.AllowAll || len(policy.Accounts) != 0 {
		t.Fatal(policy)
	}
}
