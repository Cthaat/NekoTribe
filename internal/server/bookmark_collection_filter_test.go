package server

import (
	"context"
	"database/sql"
	"encoding/json"
	"net/http/httptest"
	"strings"
	"testing"
)

type bookmarkFilterFixture struct {
	*memorySessions
	query PostListQuery
	err   error
}

func (f *bookmarkFilterFixture) ListVisiblePosts(_ context.Context, _ *int64, query PostListQuery) ([]PostDetail, int64, error) {
	f.query = query
	return nil, 5, f.err
}

func TestBookmarkFilterKeepsDecimalPageAndValidatesCollectionID(t *testing.T) {
	codec, tokens := fixture(t)
	for _, tc := range []struct {
		query      string
		enabled    bool
		collection int64
		status     int
		err        error
	}{
		{"", true, 0, 200, nil},
		{"&collection_id=unassigned", false, 0, 200, nil},
		{"&collection_id=unassigned", true, -1, 200, nil},
		{"&collection_id=12", true, 12, 200, nil},
		{"&collection_id=12&%63ollection_id=13", true, 0, 400, nil},
		{"&collection_id=01", true, 0, 400, nil},
		{"&collection_id=9007199254740992", true, 0, 400, nil},
		{"&collection_id=12", true, 12, 404, errBookmarkMissing},
		{"&collection_id=unassigned", true, -1, 503, errBookmarkSchema},
	} {
		t.Run(tc.query, func(t *testing.T) {
			repo := &bookmarkFilterFixture{memorySessions: store(), err: tc.err}
			h := NewHandlerWithConfig(codec, repo, CorsPolicy{}, RefreshConfig{bookmarkCollections: tc.enabled})
			req := httptest.NewRequest("GET", "/api/v2/users/me/bookmarks?page=1.5&page_size=2.5&q=Cat&sort=oldest&timeline=following"+tc.query, nil)
			req.Header.Set("Authorization", "Bearer "+tokens["access-hs256"])
			w := httptest.NewRecorder()
			h.ServeHTTP(w, req)
			if w.Code != tc.status || repo.query.BookmarkCollection != tc.collection || w.Header().Get("Cache-Control") != "private, no-store" {
				t.Fatal(w.Code, repo.query, w.Body.String())
			}
			if w.Code != 200 {
				return
			}
			var out struct{ Meta map[string]any }
			if json.Unmarshal(w.Body.Bytes(), &out) != nil || out.Meta["page"] != 1.5 || out.Meta["page_size"] != 2.5 ||
				out.Meta["total"] != float64(5) || out.Meta["has_next"] != true || repo.query.Search != "cat" ||
				repo.query.Sort != "oldest" || repo.query.Timeline != "following" {
				t.Fatal(w.Body.String(), repo.query)
			}
		})
	}
}

func TestBookmarkFilterCountAndRowsUseSameVisibleOwnerMembership(t *testing.T) {
	owner := int64(42)
	for _, id := range []int64{-1, 12} {
		query := parsePostListQuery("page=1.5&page_size=2.5&sort=oldest")
		query.Mode, query.BookmarkCollection = "bookmarks", id
		count, rows, _, args := postListSQL(&owner, query, false)
		for _, part := range []string{"fn_can_view_post(:viewer_id,v.post_id)=1", "b.user_id=:viewer_id", "i.owner_id=:viewer_id", "c.owner_id=i.owner_id"} {
			if !strings.Contains(count, part) || !strings.Contains(rows, part) {
				t.Fatal(part, count, rows)
			}
		}
		if strings.Contains(count, "NOT EXISTS ("+bookmarkMembershipSQL) != (id == -1) || !strings.HasSuffix(rows, "ORDER BY rn") ||
			args[len(args)-2].(sql.NamedArg).Value != 2.25 || args[len(args)-1].(sql.NamedArg).Value != 3.75 {
			t.Fatal(count, rows, args)
		}
	}
}
