package server

import (
	"database/sql"
	"strings"
	"testing"
)

func TestPostRevisionComparesFullPersistedBody(t *testing.T) {
	long := strings.Repeat("界", 4100) + "original tail"
	full := sql.NullString{String: long, Valid: true}
	newText := strings.Repeat("界", 4100) + "new tail"
	markdown := strings.Repeat("m", 4900)
	newMarkdown := markdown + "!"
	for _, tc := range []struct {
		name    string
		input   PostUpdateInput
		changed bool
	}{
		{"same body", PostUpdateInput{Content: &long}, false},
		{"change past Oracle substring", PostUpdateInput{Content: &newText}, true},
		{"same Markdown", PostUpdateInput{markdown: &postMarkdownEdit{body: &markdown}}, false},
		{"replace Markdown", PostUpdateInput{markdown: &postMarkdownEdit{body: &newMarkdown}}, true},
		{"remove Markdown", PostUpdateInput{markdown: &postMarkdownEdit{}}, true},
		{"metadata only", PostUpdateInput{Language: &newText}, false},
	} {
		t.Run(tc.name, func(t *testing.T) {
			if got := postRevisionBodyChanged(full, &markdown, tc.input); got != tc.changed {
				t.Fatal(got)
			}
		})
	}
	empty := ""
	if postRevisionBodyChanged(sql.NullString{}, nil, PostUpdateInput{Content: &empty}) ||
		postRevisionBodyChanged(full, nil, PostUpdateInput{markdown: &postMarkdownEdit{}}) {
		t.Fatal("empty input must compare as the persisted null value")
	}
}

func TestPostRevisionRetentionHasComplementaryUTCBoundary(t *testing.T) {
	if !strings.Contains(purgePostRevisionsSQL, "archived_at<=SYS_EXTRACT_UTC(SYSTIMESTAMP)-INTERVAL '90' DAY") ||
		!strings.Contains(purgePostRevisionsSQL, "ROWNUM<=256") ||
		!strings.Contains(readPostRevisionsSQL, "archived_at>TO_TIMESTAMP") {
		t.Fatal("read and sweep must apply complementary strict age boundaries")
	}
}
