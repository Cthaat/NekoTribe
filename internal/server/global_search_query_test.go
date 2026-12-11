package server

import (
	"context"
	"encoding/json"
	"os"
	"path/filepath"
	"slices"
	"strings"
	"testing"
)

func TestSearchCanonicalCombiningRuns(t *testing.T) {
	marks := strings.Repeat("\u0301", 100)
	for _, tc := range [][2]string{{marks, marks}, {"a" + marks, "á" + marks[2:]}, {"x" + marks + "\u0327", "x\u0327" + marks}, {marks + "\u034f" + marks, marks + "\u034f" + marks}} {
		if got := searchNFC(tc[0]); got != tc[1] {
			t.Errorf("canonical sequence differs for %q", tc[0])
		}
	}
	q, err := parseGlobalSearch("search", "q="+marks, "guest", nil)
	if err != nil || q.term != marks || !validSearchTerm(q.term) {
		t.Fatal("lost valid 100-scalar key")
	}
}
func TestSearchPreviewCursorBindings(t *testing.T) {
	if !validSearchTerm(searchFold(searchText("J\u030c"))) {
		t.Fatal("lost legitimate ASCII-folded history key")
	}
	key := make([]byte, 32)
	q := searchRequest{resource: "search", viewer: "guest", term: "café<&", kind: "all", limit: 2}
	last := searchPosition{kind: "posts", class: 0, id: "10"}
	token := q.cursor(last, key)
	if got, err := q.readCursor(token, key); err != nil || *got != last {
		t.Fatalf("cursor round trip: %v", err)
	}
	for _, change := range []func(*searchRequest){func(v *searchRequest) { v.viewer = "42" }, func(v *searchRequest) { v.term = "x" }, func(v *searchRequest) { v.kind = "tags" }, func(v *searchRequest) { v.limit++ }, func(v *searchRequest) { v.resource = "history" }} {
		other := q
		change(&other)
		if _, err := other.readCursor(token, key); err == nil {
			t.Fatal("accepted foreign cursor")
		}
	}
}

func TestFrozenSearchGoldenCursors(t *testing.T) {
	path := filepath.Join("..", "..", "contract-releases", searchPreviewDigest, "contracts", "scenarios", "global-search.json")
	b, err := os.ReadFile(path)
	if os.IsNotExist(err) {
		t.Skip("frozen 230 fixtures arrive with prestage PR 146")
	}
	if err != nil {
		t.Fatal(err)
	}
	var fixture struct {
		Cases []struct {
			ID    string
			Given struct{ Token string }
		}
	}
	if err = json.Unmarshal(b, &fixture); err != nil {
		t.Fatal(err)
	}
	key := make([]byte, 32)
	for i := range key {
		key[i] = byte(i)
	}
	seen := 0
	for _, v := range fixture.Cases {
		q := searchRequest{resource: "search", viewer: "guest", term: "café<&", kind: "all", limit: 2}
		expected := searchPosition{kind: "posts", id: "10"}
		switch v.ID {
		case "cursor-golden-search", "cursor-golden-escaped":
		case "cursor-golden-history":
			q = searchRequest{resource: "history", viewer: "42", kind: "all", limit: 1}
			expected = searchPosition{stamp: "2026-11-28T12:00:00.123456Z", term: "猫"}
		default:
			continue
		}
		pos, err := q.readCursor(v.Given.Token, key)
		if err != nil || *pos != expected {
			t.Fatalf("%s: %v", v.ID, err)
		}
		seen++
	}
	if seen != 3 {
		t.Fatalf("found %d frozen cursors", seen)
	}
}

type searchFixture map[string][][3]string

func (f searchFixture) VisitSearch(_ context.Context, _ int64, kind, term, id string, visit func(string, string, string, bool)) error {
	for _, row := range f[kind] {
		if id == "" || id == row[0] {
			visit(row[0], row[1], row[2], true)
		}
	}
	return nil
}
func TestSearchGlobalPageAndSuggestions(t *testing.T) {
	ctx := context.Background()
	q := searchRequest{term: "cat", kind: "all", limit: 2}
	f := searchFixture{"posts": {{"10", "cat", ""}, {"2", "Cat", ""}, {"1", "cats", ""}}, "tags": {{"cat", "cat", ""}}}
	data, next, public, err := q.search(ctx, f, 0)
	if err != nil || next == nil || public.id != "2" || data.Counts["posts"] != 3 || data.Sections["posts"][0].ID != "2" || data.Sections["posts"][1].ID != "10" {
		t.Fatal("first page")
	}
	q.after = next
	data, next, _, err = q.search(ctx, f, 0)
	if err != nil || next != nil || data.Sections["posts"][0].ID != "1" || data.Sections["tags"][0].ID != "cat" {
		t.Fatal("continuation")
	}
	items, err := q.suggestions(ctx, f, 0)
	if err != nil || len(items) != 2 || items[0].Text != "Cat" || items[1].Text != "cats" {
		t.Fatal("suggestions")
	}
	if !slices.Equal(searchHighlights("🐈Cat猫CAT", "cat"), []searchRange{{1, 4}, {5, 8}}) {
		t.Fatal("scalar offsets")
	}
}
