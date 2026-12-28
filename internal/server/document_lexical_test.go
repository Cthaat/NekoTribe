package server

import (
	"database/sql"
	"encoding/json"
	"slices"
	"strings"
	"testing"

	"github.com/Cthaat/NekoTribe/backend-go/contracts"
)

func TestGroupDocumentLexical(t *testing.T) {
	var fixture struct {
		Vectors []struct {
			Query  string
			Tokens []string
		}
	}
	if err := json.Unmarshal(contracts.DocumentLexicalRules(), &fixture); err != nil || len(fixture.Vectors) < 10 {
		t.Fatal("invalid lexical contract")
	}
	for _, vector := range fixture.Vectors {
		_, got := documentTerms(vector.Query)
		if !slices.Equal(got, vector.Tokens) {
			t.Errorf("%q: got %v, expected %v", vector.Query, got, vector.Tokens)
		}
	}
	for _, input := range []string{"", "什么？", strings.Repeat("a", 257), string([]byte{0xff})} {
		if statement, _ := documentLexicalSQL(input, 5); statement != "" {
			t.Error("invalid query generated SQL")
		}
	}
	for _, limit := range []int{0, 21} {
		if statement, _ := documentLexicalSQL("周三", limit); statement != "" {
			t.Error("invalid limit")
		}
	}
	const unsafeText = "x%'_ :evil --"
	query, args := documentLexicalSQL(unsafeText, 5)
	if strings.Contains(query, unsafeText) || strings.Contains(query, ":evil") || len(args) != 4 ||
		args[0].(sql.NamedArg).Value != unsafeText || args[3].(sql.NamedArg).Value != 5 {
		t.Fatal("terms must be bound")
	}
	checks := []string{"g.is_active=1 AND g.is_deleted=0", "gm.user_id=:viewer_id AND gm.status='active'",
		"u.user_id=gm.user_id AND u.is_active=1 AND u.status='active'", "d.group_id=:group_id",
		"DBMS_LOB.GETLENGTH(d.content) BETWEEN 1 AND 65536", "THEN 49", "THEN 3", "THEN 1",
		"WHERE lexical_score>0 ORDER BY lexical_score DESC, doc_id DESC FETCH FIRST :row_limit ROWS ONLY"}
	for _, part := range checks {
		if !strings.Contains(query, part) {
			t.Errorf("missing %s", part)
		}
	}
	if strings.Count(query, "THEN 3 ELSE") != 2 || strings.Count(query, "THEN 1 ELSE") != 2 {
		t.Error("one score per distinct term per field")
	}
}
