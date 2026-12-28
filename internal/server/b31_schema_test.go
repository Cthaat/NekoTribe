package server

import (
	"encoding/json"
	"testing"

	"github.com/Cthaat/NekoTribe/backend-go/contracts"
)

func TestB31CatalogDirectionalIndexes(t *testing.T) {
	var catalog schemaCatalog
	if json.Unmarshal(contracts.B31PersistenceSchemaCatalog, &catalog) != nil || !validB31Catalog(catalog) {
		t.Fatal("B3.1 persistence catalog not recognized")
	}
	indexes, descending := 0, 0
	for _, step := range catalog.Feature.Steps {
		if step.Kind != "index" {
			continue
		}
		indexes++
		index, err := inlineDirectionalIndex(step)
		if step.Name == "UQ_PUSH_ENDPOINT" {
			if err != nil || !index.Unique || string(index.Columns) != `["ENDPOINT"]` || index.Directions[0] != "ASC" {
				t.Fatal("push endpoint must be globally unique")
			}
			step.Columns = json.RawMessage(`["USER_ID ASC","ENDPOINT ASC"]`)
			if _, err := inlineDirectionalIndex(step); err == nil {
				t.Fatal("per-owner uniqueness must not pass")
			}
			continue
		}
		var names []string
		if err != nil || json.Unmarshal(index.Columns, &names) != nil || len(names) != 2 || len(index.Directions) != 2 || index.Directions[0] != "ASC" {
			t.Fatalf("bad index shape %s", step.Name)
		}
		if index.Directions[1] == "DESC" {
			descending++
			encoded := []string{`SYS_OP_DESCEND("` + names[1] + `")`}
			if !b23IndexColumnMatches("SYS_NC00008$", names[1], "DESC", encoded) ||
				b23IndexColumnMatches("SYS_NC00008$", names[0], "DESC", encoded) ||
				b23IndexColumnMatches("SYS_NC00008$", names[1], "ASC", encoded) {
				t.Fatal("descending expression must match the expected column")
			}
		}
	}
	if indexes != 5 || descending != 2 {
		t.Fatalf("got %d indexes and %d descending keys", indexes, descending)
	}
	catalog.Revision++
	if validB31Catalog(catalog) {
		t.Fatal("unknown catalog revision accepted")
	}
	for _, raw := range []string{`[]`, `["POST_ID"]`, `["POST_ID SIDEWAYS"]`, `["POST_ID DESC EXTRA"]`} {
		if _, err := inlineDirectionalIndex(schemaStep{Columns: json.RawMessage(raw)}); err == nil {
			t.Fatalf("invalid index accepted: %s", raw)
		}
	}
}
