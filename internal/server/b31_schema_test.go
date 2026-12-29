package server

import (
	"database/sql"
	"encoding/json"
	"maps"
	"os"
	"path/filepath"
	"strings"
	"testing"

	"github.com/Cthaat/NekoTribe/backend-go/contracts"
)

func TestD1UnifiedSchemaCatalogs(t *testing.T) {
	paths, err := filepath.Glob("../../contracts/requirements/*-schema-catalog.json")
	if err != nil || len(paths) != 23 {
		t.Fatalf("catalogs = %d, %v", len(paths), err)
	}
	var authority schemaCatalog
	if err := json.Unmarshal(contracts.B31PersistenceSchemaCatalog, &authority); err != nil {
		t.Fatal(err)
	}
	for _, path := range paths {
		t.Run(filepath.Base(path), func(t *testing.T) {
			raw, err := os.ReadFile(path)
			if err != nil {
				t.Fatal(err)
			}
			var cat schemaCatalog
			if err := json.Unmarshal(raw, &cat); err != nil {
				t.Fatal(err)
			}
			if len(cat.MigrationChecksums) != 127 || !maps.Equal(cat.MigrationChecksums, authority.MigrationChecksums) {
				t.Fatal("inconsistent migration checksums")
			}
			// Search history has its own dictionary validator.
			if cat.Feature.ID == "global-search" {
				if cat.Revision != 1 || len(cat.Feature.Steps) != 3 || cat.Feature.Steps[0].Table != historyTableStep.Table {
					t.Fatal("invalid search catalog")
				}
			} else if !schemaCatalogMatches(cat, cat.Feature.ID) {
				t.Fatalf("unrecognized feature %s", cat.Feature.ID)
			}
		})
	}
}

func TestB31ReadinessAfterExportMigration(t *testing.T) {
	var cat schemaCatalog
	if err := json.Unmarshal(contracts.B31PersistenceSchemaCatalog, &cat); err != nil {
		t.Fatal(err)
	}
	if !validB31Catalog(cat) {
		t.Fatal("expected revision 4 with 18 + 3 + 7 steps")
	}
	// Build dictionary rows independently of the readiness code, starting with
	// the original 14 steps and applying D1's physical changes below.
	base := cat
	base.Feature.Steps = base.Feature.Steps[:14:14]
	base.Feature.Steps = append(base.Feature.Steps, cat.RelatedFeatures[0].Steps...)
	base.Feature.Steps = append(base.Feature.Steps, cat.RelatedFeatures[1].Steps[2:]...)
	raw, err := json.Marshal(base)
	if err != nil {
		t.Fatal(err)
	}
	f := postFeatureSchemaFixture(t, raw)
	for name, item := range f.snapshot["indexes"].(map[string]any) {
		index := item.(map[string]any)
		index["INDEX_TYPE"], index["VISIBILITY"] = "NORMAL", "VISIBLE"
		if name == "UQ_PUSH_ENDPOINT" || name == "UQ_PUSH_DEVICE_TOKEN" {
			index["UNIQUENESS"] = "UNIQUE"
		}
		for i, v := range index["columns"].([]any) {
			col := v.(map[string]any)
			column, direction, _ := strings.Cut(col["COLUMN_NAME"].(string), " ")
			col["COLUMN_NAME"], col["DESCEND"], col["COLUMN_POSITION"] = column, direction, float64(i+1)
		}
	}
	tables := f.snapshot["tables"].(map[string]any)
	push := tables["N_PUSH_SUBSCRIPTIONS"].(map[string]any)
	platform := map[string]any{"COLUMN_NAME": "PLATFORM", "DATA_TYPE": "VARCHAR2", "CHAR_LENGTH": float64(16), "NULLABLE": "N", "DATA_DEFAULT": "'web_push'"}
	token := map[string]any{"COLUMN_NAME": "DEVICE_TOKEN", "DATA_TYPE": "VARCHAR2", "CHAR_LENGTH": float64(4000), "CHAR_USED": "B", "DATA_LENGTH": float64(4000), "NULLABLE": "Y"}
	push["columns"] = append(push["columns"].([]any), platform, token)
	checkPlatform := map[string]any{"CONSTRAINT_NAME": "SYS_C007", "CONSTRAINT_TYPE": "C", "SEARCH_CONDITION_VC": `("PLATFORM" IN ('fcm','apns','web_push'))`, "STATUS": "ENABLED", "VALIDATED": "VALIDATED", "columns": []any{}, "referencedColumns": []any{}}
	push["constraints"] = append(push["constraints"].([]any), checkPlatform)
	unique := f.snapshot["indexes"].(map[string]any)["UQ_PUSH_DEVICE_TOKEN"].(map[string]any)
	digest := tables["N_KNOWLEDGE_INDEX_OUTBOX"].(map[string]any)["columns"].([]any)[5].(map[string]any)
	digestCheck := tables["N_KNOWLEDGE_INDEX_OUTBOX"].(map[string]any)["constraints"].([]any)[5].(map[string]any)
	delivery := tables["N_PUSH_DELIVERY_OUTBOX"].(map[string]any)["columns"].([]any)[11].(map[string]any)
	table := tables["N_ACCOUNT_EXPORT_JOBS"].(map[string]any)
	attempt := map[string]any{"COLUMN_NAME": "ATTEMPT_COUNT", "DATA_TYPE": "NUMBER", "DATA_PRECISION": float64(10), "DATA_SCALE": float64(0), "NULLABLE": "N", "DATA_DEFAULT": "0"}
	code := map[string]any{"COLUMN_NAME": "LAST_ERROR_CODE", "DATA_TYPE": "VARCHAR2", "CHAR_LENGTH": float64(64), "NULLABLE": "Y"}
	failedAt := map[string]any{"COLUMN_NAME": "FAILED_AT", "DATA_TYPE": "TIMESTAMP(6)", "NULLABLE": "Y"}
	table["columns"] = append(table["columns"].([]any), attempt, code, failedAt)
	status := table["constraints"].([]any)[3].(map[string]any)
	old := status["SEARCH_CONDITION_VC"]
	status["CONSTRAINT_NAME"] = "CK_EXPORT_JOBS_STATUS"
	status["SEARCH_CONDITION_VC"] = "STATUS IN ('failed','pending','running','ready','expired')"
	db := sql.OpenDB(f)
	defer db.Close()
	check := func() error { return validateFeatureSchema(t.Context(), db, cat, "b31-persistence") }
	if check() != nil {
		t.Fatal("valid D1-D3 schema rejected")
	}
	for _, tc := range []struct {
		row     map[string]any
		field   string
		invalid any
	}{
		{attempt, "DATA_DEFAULT", "1"}, {attempt, "NULLABLE", "Y"}, {code, "CHAR_LENGTH", float64(63)},
		{failedAt, "DATA_TYPE", "DATE"}, {status, "SEARCH_CONDITION_VC", old},
		{status, "CONSTRAINT_NAME", "OTHER"}, {status, "VALIDATED", "NOT VALIDATED"}, {status, "STATUS", "DISABLED"},
		{platform, "DATA_DEFAULT", "'fcm'"}, {checkPlatform, "SEARCH_CONDITION_VC", "PLATFORM IN ('fcm','web_push')"},
		{token, "CHAR_USED", "C"}, {token, "DATA_LENGTH", float64(4096)}, {unique, "UNIQUENESS", "NONUNIQUE"},
		{digest, "NULLABLE", "Y"}, {digestCheck, "SEARCH_CONDITION_VC", "version_digest IS NOT NULL"},
		{delivery, "DATA_TYPE", "DATE"},
	} {
		previous := tc.row[tc.field]
		tc.row[tc.field] = tc.invalid
		if check() == nil {
			t.Errorf("accepted %s = %v", tc.field, tc.invalid)
		}
		tc.row[tc.field] = previous
	}
	if check() != nil || cat.Feature.Steps[11].Constraints[3].Expression != old {
		t.Fatal("catalog mutated during validation")
	}
}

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
