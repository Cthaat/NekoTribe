package server

import (
	"context"
	"database/sql"
	"encoding/json"
	"os"
	"strings"
	"testing"
)

func TestPostRevisionMarkdownRequiresProofOfAbsence(t *testing.T) {
	raw, err := os.ReadFile("../../contracts/scenarios/two-factor-readiness.json")
	if err != nil {
		t.Fatal(err)
	}
	for _, tc := range []struct {
		name, objectType string
		recorded         bool
		unavailable      bool
	}{
		{name: "legacy with authoritative ledger"},
		{name: "recorded table missing", recorded: true, unavailable: true},
		{name: "public alias", objectType: "PUBLIC SYNONYM", unavailable: true},
		{name: "local view", objectType: "VIEW", unavailable: true},
		{name: "partial table", objectType: "TABLE", unavailable: true},
	} {
		t.Run(tc.name, func(t *testing.T) {
			var fixture struct{ Baseline map[string]any }
			if err := json.Unmarshal(raw, &fixture); err != nil {
				t.Fatal(err)
			}
			snapshot := fixture.Baseline
			objects := []any{map[string]any{"OBJECT_NAME": "N_SCHEMA_MIGRATIONS", "OBJECT_TYPE": "TABLE"}}
			if tc.objectType != "" {
				objects = append(objects, map[string]any{"OBJECT_NAME": "N_POST_MARKDOWN", "OBJECT_TYPE": tc.objectType})
			}
			snapshot["optionalObjects"] = objects
			if tc.recorded {
				snapshot["records"] = append(snapshot["records"].([]any), map[string]any{"STEP_ID": "t25-post-markdown"})
			}
			var calls []string
			var connections int
			db := sql.OpenDB(schemaFixtureConnector{snapshot, &calls, &connections})
			defer db.Close()
			hasTable, err := postRevisionMarkdownTable(context.Background(), db)
			if hasTable || (err != nil) != tc.unavailable || tc.unavailable && err != errPostRevisionsUnavailable {
				t.Fatal(hasTable, err, calls)
			}
		})
	}
}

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
