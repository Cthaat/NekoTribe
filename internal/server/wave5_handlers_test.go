package server

import (
	"context"
	"encoding/json"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"

	"github.com/Cthaat/NekoTribe/backend-go/contracts"
)

func TestParseUIPreferencesPatchValidationAndSQL(t *testing.T) {
	patch, err := parseUIPreferencesPatch(map[string]any{
		"theme_mode":      "dark",
		"font_size":       "large",
		"compact_mode":    true,
		"motion_feel":     "springy",
		"glass_intensity": "subtle",
	})
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if patch.Fields["theme_mode"] != "dark" || patch.Fields["font_size"] != "large" ||
		patch.Fields["compact_mode"] != 1 || patch.Fields["motion_feel"] != "springy" ||
		patch.Fields["glass_intensity"] != "subtle" {
		t.Fatalf("unexpected parsed fields: %+v", patch.Fields)
	}
	stmt, args, ok := uiPreferencesUpdateStatement(42, patch)
	if !ok || !strings.Contains(stmt, "UPDATE n_user_ui_preferences SET") || len(args) != 6 {
		t.Fatalf("unexpected update statement: ok=%v len(args)=%d stmt=%s", ok, len(args), stmt)
	}

	emptyPatch, err := parseUIPreferencesPatch(map[string]any{})
	if err != nil {
		t.Fatalf("empty patch should succeed: %v", err)
	}
	if _, _, hasUpdate := uiPreferencesUpdateStatement(42, emptyPatch); hasUpdate {
		t.Fatal("empty patch should not generate UPDATE statement")
	}

	invalidCases := []map[string]any{
		{"theme_mode": "neon"},
		{"font_size": "huge"},
		{"motion_feel": "bouncy"},
		{"glass_intensity": "frosted"},
	}
	for _, tc := range invalidCases {
		if _, err := parseUIPreferencesPatch(tc); err == nil {
			t.Fatalf("expected validation error for %+v", tc)
		}
	}
}

func TestParseUserFeedbackSubmissionValidation(t *testing.T) {
	valid, err := parseUserFeedbackSubmission(map[string]any{
		"subject": "  Wave 5\n\tFeedback  ",
		"message": "  Everything feels crisp and responsive!  ",
	})
	if err != nil {
		t.Fatalf("unexpected error: %v", err)
	}
	if valid.Category != "other" || valid.ClientPlatform != "web" || valid.PagePath != nil ||
		valid.Subject != "Wave 5  Feedback" {
		t.Fatalf("unexpected parsed feedback: %+v", valid)
	}

	withPath, err := parseUserFeedbackSubmission(map[string]any{
		"category":        "UX",
		"subject":         "Glass blur",
		"message":         "Subtle glass looks great on mobile.",
		"page_path":       "/settings\x00\x07/appearance",
		"client_platform": "Flutter",
	})
	if err != nil {
		t.Fatalf("unexpected error with page_path: %v", err)
	}
	if withPath.Category != "ux" || withPath.ClientPlatform != "flutter" ||
		withPath.PagePath == nil || *withPath.PagePath != "/settings/appearance" {
		t.Fatalf("unexpected sanitized feedback: %+v", withPath)
	}

	invalidCases := []map[string]any{
		{"category": "spam", "subject": "ok", "message": "valid message body"},
		{"subject": "", "message": "valid message body"},
		{"subject": strings.Repeat("a", 121), "message": "valid message body"},
		{"subject": "ok", "message": "1234"},
		{"subject": "ok", "message": strings.Repeat("b", 2001)},
		{"subject": "ok", "message": "valid message body", "page_path": 123},
		{"subject": "ok", "message": "valid message body", "page_path": strings.Repeat("x", 256)},
		{"subject": "ok", "message": "valid message body", "client_platform": "ios"},
	}
	for _, tc := range invalidCases {
		if _, err := parseUserFeedbackSubmission(tc); err == nil {
			t.Fatalf("expected validation error for %+v", tc)
		}
	}
}

func TestWave5EmbeddedSchemaCatalogs(t *testing.T) {
	cases := []struct {
		name      string
		raw       []byte
		featureID string
		steps     int
	}{
		{"call-history", contracts.CallHistorySchemaCatalog, "call-history", 6},
		{"ui-preferences", contracts.UIPreferencesSchemaCatalog, "ui-preferences", 1},
		{"group-post-bookmarks", contracts.GroupPostBookmarksSchemaCatalog, "group-post-bookmarks", 3},
		{"user-feedback", contracts.UserFeedbackSchemaCatalog, "user-feedback", 3},
		{"b31-persistence", contracts.B31PersistenceSchemaCatalog, "b31-persistence", 14},
	}
	for _, tc := range cases {
		var cat schemaCatalog
		if err := json.Unmarshal(tc.raw, &cat); err != nil {
			t.Fatalf("%s failed to unmarshal: %v", tc.name, err)
		}
		if !schemaCatalogMatches(cat, tc.featureID) || cat.Feature.ID != tc.featureID || len(cat.Feature.Steps) != tc.steps {
			t.Fatalf("%s mismatch: got feature=%q steps=%d, want feature=%q steps=%d",
				tc.name, cat.Feature.ID, len(cat.Feature.Steps), tc.featureID, tc.steps)
		}
		cat.Revision++
		if schemaCatalogMatches(cat, tc.featureID) {
			t.Fatalf("%s accepted a different revision", tc.name)
		}
		for _, step := range cat.Feature.Steps {
			if step.Kind != "index" || tc.featureID == "call-history" {
				continue
			}
			index, err := inlineDirectionalIndex(step)
			if err != nil || !usesInlineIndexDirections(tc.featureID) {
				t.Fatalf("unhandled catalog index %s", step.Name)
			}
			switch step.Name {
			case "IDX_GROUP_POST_BOOKMARKS_USER", "IDX_USER_FEEDBACK_USER":
				if strings.Join(index.Directions, ",") != "ASC,DESC,DESC" {
					t.Fatalf("wrong index directions for %s", step.Name)
				}
			}
		}
	}
}

type stubWave5BookmarkRepo struct {
	SessionRepository
	lastBookmarked bool
}

func (s *stubWave5BookmarkRepo) WriteGroupPostBookmark(_ context.Context, _, group, post int64, bookmarked bool) (map[string]any, error) {
	s.lastBookmarked = bookmarked
	return map[string]any{"post_id": post, "group_id": group, "is_bookmarked": bookmarked}, nil
}

func (s *stubWave5BookmarkRepo) ListMyGroupBookmarks(_ context.Context, _ int64, _ SessionPage, _ StorageURLPolicy) ([]groupPost, int64, error) {
	return []groupPost{}, 0, nil
}

func TestGroupPostBookmarkRouteValidationAndWrite(t *testing.T) {
	codec, tokens := fixture(t)
	repo := &stubWave5BookmarkRepo{SessionRepository: store()}
	h := NewHandler(codec, repo, CorsPolicy{})

	// Unauthenticated -> 401
	w := httptest.NewRecorder()
	h.ServeHTTP(w, httptest.NewRequest(http.MethodPost, "/api/v2/groups/7/posts/5/bookmarks", nil))
	if w.Code != http.StatusUnauthorized {
		t.Fatalf("expected 401 unauthenticated, got %d: %s", w.Code, w.Body)
	}

	// Invalid post_id -> 400
	reqBad := httptest.NewRequest(http.MethodPost, "/api/v2/groups/7/posts/abc/bookmarks", nil)
	reqBad.Header.Set("Authorization", "Bearer "+tokens["access-hs256"])
	w = httptest.NewRecorder()
	h.ServeHTTP(w, reqBad)
	if w.Code != http.StatusBadRequest {
		t.Fatalf("expected 400 for invalid post_id, got %d: %s", w.Code, w.Body)
	}

	// POST bookmark -> 200
	reqAdd := httptest.NewRequest(http.MethodPost, "/api/v2/groups/7/posts/5/bookmarks", nil)
	reqAdd.Header.Set("Authorization", "Bearer "+tokens["access-hs256"])
	w = httptest.NewRecorder()
	h.ServeHTTP(w, reqAdd)
	if w.Code != http.StatusOK || !repo.lastBookmarked {
		t.Fatalf("expected 200 POST bookmark, got %d (bookmarked=%v): %s", w.Code, repo.lastBookmarked, w.Body)
	}

	// DELETE bookmark -> 200
	reqDel := httptest.NewRequest(http.MethodDelete, "/api/v2/groups/7/posts/5/bookmarks", nil)
	reqDel.Header.Set("Authorization", "Bearer "+tokens["access-hs256"])
	w = httptest.NewRecorder()
	h.ServeHTTP(w, reqDel)
	if w.Code != http.StatusOK || repo.lastBookmarked {
		t.Fatalf("expected 200 DELETE bookmark, got %d (bookmarked=%v): %s", w.Code, repo.lastBookmarked, w.Body)
	}
}
