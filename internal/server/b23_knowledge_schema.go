package server

import (
	"context"
	"crypto/sha256"
	"database/sql"
	"encoding/hex"
	"encoding/json"
	"path/filepath"
	"regexp"
	"strings"
)

const (
	b23KnowledgeFeature = "b23-group-knowledge-docs"
	b23KnowledgeCatalog = "B23-GROUP-KNOWLEDGE-DOCS-SCHEMA-CATALOG"
)

type b23SchemaChoice struct {
	catalog schemaCatalog
}

func loadB23SchemaChoice(scope, path string) (*b23SchemaChoice, error) {
	if scope == "" && path == "" {
		return nil, nil
	}
	want, count := "", 0
	switch scope {
	case "b21-b22":
		want, count = "64d499fb4872b7c75878530a765fce9f01f7bd44e546f9c8a4feea150e74d911", 83
	case "b13-b21-b22":
		want, count = "2f588dfcb99cd43456e9fbb23f8b309709a79721fa6ecac7606b95fe3df9870d", 92
	default:
		return nil, errConfig
	}
	if !filepath.IsAbs(path) {
		return nil, errConfig
	}
	raw := readAIModelConfigBytes(path)
	digest := sha256.Sum256(raw)
	var choice b23SchemaChoice
	if hex.EncodeToString(digest[:]) != want || json.Unmarshal(raw, &choice.catalog) != nil ||
		choice.catalog.ID != b23KnowledgeCatalog || choice.catalog.Revision != 1 ||
		choice.catalog.Feature.ID != b23KnowledgeFeature || len(choice.catalog.Feature.Steps) != 3 ||
		len(choice.catalog.MigrationChecksums) != count {
		return nil, errConfig
	}
	return &choice, nil
}

type selectedSchemaCatalogKey struct{}

// WithSchemaCatalog carries the deployment choice to legacy readiness checks
// independently of whether any B2.3 HTTP entry point is enabled.
func (c RefreshConfig) WithSchemaCatalog(ctx context.Context) context.Context {
	if c.b23Schema != nil {
		return context.WithValue(ctx, selectedSchemaCatalogKey{}, c.b23Schema)
	}
	return ctx
}

func selectedSchemaCatalog(ctx context.Context) *b23SchemaChoice {
	policy, _ := ctx.Value(selectedSchemaCatalogKey{}).(*b23SchemaChoice)
	return policy
}

func (choice *b23SchemaChoice) compatibleWith(original schemaCatalog) bool {
	if original.Ledger.Table != choice.catalog.Ledger.Table {
		return false
	}
	for id, checksum := range original.MigrationChecksums {
		if choice.catalog.MigrationChecksums[id] != checksum {
			return false
		}
	}
	return true
}

// The current owner must have a single physical object, with neither a private
// nor a public alias capable of replacing the intended object.
func b23PhysicalObject(ctx context.Context, q schemaQueryer, name, kind string) (bool, error) {
	nameBind := sql.Named("name", name)
	synonyms, err := schemaRows(ctx, q, `SELECT synonym_name FROM all_synonyms
WHERE owner='PUBLIC' AND synonym_name=:name`, nameBind)
	if err != nil || len(synonyms) != 0 {
		return false, errSessionStore
	}
	objects, err := schemaRows(ctx, q, `SELECT object_type,status FROM user_objects WHERE object_name=:name AND subobject_name IS NULL`, nameBind)
	if err != nil {
		return false, errSessionStore
	}
	if len(objects) == 0 {
		return false, nil
	}
	if len(objects) != 1 || schemaText(objects[0]["OBJECT_TYPE"]) != kind || schemaText(objects[0]["STATUS"]) != "VALID" {
		return false, errSessionStore
	}
	return true, nil
}

func (choice *b23SchemaChoice) ledger(ctx context.Context, q schemaQueryer, allowAbsent bool) (map[string]string, error) {
	exists, err := b23PhysicalObject(ctx, q, choice.catalog.Ledger.Table, "TABLE")
	if err != nil {
		return nil, errSessionStore
	}
	if !exists && allowAbsent {
		return nil, nil
	}
	if !exists || checkB23ExactTable(ctx, q, choice.catalog.Ledger) != nil {
		return nil, errSessionStore
	}
	rows, err := schemaRows(ctx, q, "SELECT step_id, checksum FROM n_schema_migrations")
	if err != nil {
		return nil, errSessionStore
	}
	actual := make(map[string]string, len(rows))
	for _, row := range rows {
		id, checksum := schemaText(row["STEP_ID"]), schemaText(row["CHECKSUM"])
		if want := choice.catalog.MigrationChecksums[id]; want == "" || want != checksum || actual[id] != "" {
			return nil, errSessionStore
		}
		actual[id] = checksum
	}
	return actual, nil
}

func readyKnowledgeDocsSchema(ctx context.Context, q schemaQueryer) error {
	choice := selectedSchemaCatalog(ctx)
	if choice == nil || !schemaOwnerMatches(ctx, q) {
		return errSessionStore
	}
	actual, err := choice.ledger(ctx, q, false)
	if err != nil {
		return err
	}
	for _, step := range choice.catalog.Feature.Steps {
		if !step.RequiresRecorded || actual[step.ID] == "" || actual[step.ID] != choice.catalog.MigrationChecksums[step.ID] {
			return errSessionStore
		}
	}
	for _, step := range choice.catalog.Feature.Steps {
		kind := map[string]string{"table": "TABLE", "index": "INDEX", "sequence": "SEQUENCE"}[step.Kind]
		if exists, err := b23PhysicalObject(ctx, q, step.Name, kind); kind == "" || err != nil || !exists {
			return errSessionStore
		}
		switch step.Kind {
		case "table":
			if checkB23ExactTable(ctx, q, step) != nil {
				return errSessionStore
			}
		case "sequence":
			rows, err := schemaRows(ctx, q, `SELECT increment_by,cycle_flag,max_value FROM user_sequences WHERE sequence_name=:name`, sql.Named("name", step.Name))
			if err != nil || len(rows) != 1 || schemaText(rows[0]["CYCLE_FLAG"]) != "N" {
				return errSessionStore
			}
			increment, ok := schemaInt(rows[0]["INCREMENT_BY"])
			maxValue, maxOK := schemaInt(rows[0]["MAX_VALUE"])
			if !ok || increment != 1 || !maxOK || maxValue != step.MaxValue || maxValue <= 0 {
				return errSessionStore
			}
		case "index":
			if checkB23KnowledgeIndex(ctx, q, step) != nil {
				return errSessionStore
			}
		}
	}
	return nil
}

func checkB23ExactTable(ctx context.Context, q schemaQueryer, step schemaStep) error {
	if checkSchemaTable(ctx, q, step) != nil {
		return errSessionStore
	}
	var columns []schemaColumn
	if json.Unmarshal(step.Columns, &columns) != nil {
		return errSessionStore
	}
	name := sql.Named("name", step.Table)
	rows, err := schemaRows(ctx, q, `SELECT column_name,char_used,data_length,data_scale,default_on_null,identity_column
FROM user_tab_columns WHERE table_name=:name ORDER BY column_id`, name)
	if err != nil || len(rows) != len(columns) {
		return errSessionStore
	}
	notNull := map[string]bool{}
	for i, column := range columns {
		row := rows[i]
		if schemaText(row["COLUMN_NAME"]) != column.Name || schemaText(row["DEFAULT_ON_NULL"]) != "NO" ||
			schemaText(row["IDENTITY_COLUMN"]) != "NO" || strings.HasPrefix(column.Type, "NUMBER(") && row["DATA_SCALE"] == nil {
			return errSessionStore
		}
		if column.CharUsed == "B" {
			length, ok := schemaInt(row["DATA_LENGTH"])
			if !ok || column.Type != "VARCHAR2(256)" || length != 256 || schemaText(row["CHAR_USED"]) != "B" {
				return errSessionStore
			}
		}
		if !column.Nullable {
			notNull[column.Name+"ISNOTNULL"] = true
		}
	}
	constraints, err := schemaRows(ctx, q, `SELECT constraint_name,constraint_type,deferrable,search_condition_vc,
CASE WHEN r_owner=USER THEN 1 ELSE 0 END AS local_reference FROM user_constraints WHERE table_name=:name`, name)
	if err != nil {
		return errSessionStore
	}
	seen := map[int]bool{}
	for _, row := range constraints {
		kind := schemaText(row["CONSTRAINT_TYPE"])
		if kind == "C" && notNull[normalizeSchemaExpression(schemaText(row["SEARCH_CONDITION_VC"]))] {
			continue
		}
		expected := -1
		for i, constraint := range step.Constraints {
			if constraint.Type == kind && (!step.RequiresRecorded || constraint.Name == schemaText(row["CONSTRAINT_NAME"])) {
				expected = i
				break
			}
		}
		local, _ := schemaInt(row["LOCAL_REFERENCE"])
		if expected < 0 || seen[expected] || schemaText(row["DEFERRABLE"]) != "NOT DEFERRABLE" || kind == "R" && local != 1 {
			return errSessionStore
		}
		seen[expected] = true
	}
	if len(seen) != len(step.Constraints) {
		return errSessionStore
	}
	return nil
}

func checkB23KnowledgeIndex(ctx context.Context, q schemaQueryer, step schemaStep) error {
	name := sql.Named("name", step.Name)
	rows, err := schemaRows(ctx, q, `SELECT table_name,uniqueness,status,visibility,index_type,funcidx_status FROM user_indexes
WHERE index_name=:name AND table_owner=USER`, name)
	if err != nil || len(rows) != 1 || schemaText(rows[0]["TABLE_NAME"]) != step.Table ||
		schemaText(rows[0]["UNIQUENESS"]) != "NONUNIQUE" || schemaText(rows[0]["STATUS"]) != "VALID" ||
		schemaText(rows[0]["VISIBILITY"]) != "VISIBLE" || schemaText(rows[0]["FUNCIDX_STATUS"]) == "DISABLED" {
		return errSessionStore
	}
	if kind := schemaText(rows[0]["INDEX_TYPE"]); kind != "NORMAL" && kind != "FUNCTION-BASED NORMAL" {
		return errSessionStore
	}
	columns, err := schemaRows(ctx, q, `SELECT column_name,column_position,descend FROM user_ind_columns
WHERE index_name=:name AND table_owner=USER ORDER BY column_position`, name)
	var want []string
	if err != nil || json.Unmarshal(step.Columns, &want) != nil || len(want) != len(columns) || len(want) != len(step.Directions) {
		return errSessionStore
	}
	expressions, err := schemaRows(ctx, q, `SELECT column_position,column_expression
FROM XMLTABLE('/ROWSET/ROW' PASSING DBMS_XMLGEN.GETXMLTYPE(
  'SELECT column_position,column_expression FROM user_ind_expressions WHERE index_name=' || DBMS_ASSERT.ENQUOTE_LITERAL(:name))
  COLUMNS column_position NUMBER PATH 'COLUMN_POSITION',
          column_expression VARCHAR2(4000) PATH 'COLUMN_EXPRESSION')`, name)
	if err != nil {
		return errSessionStore
	}
	for position, column := range columns {
		gotPosition, ok := schemaInt(column["COLUMN_POSITION"])
		if !ok || gotPosition != int64(position+1) || schemaText(column["DESCEND"]) != step.Directions[position] {
			return errSessionStore
		}
		var positionExpressions []string
		for _, row := range expressions {
			if index, ok := schemaInt(row["COLUMN_POSITION"]); ok && index == gotPosition {
				positionExpressions = append(positionExpressions, strings.TrimSpace(schemaText(row["COLUMN_EXPRESSION"])))
			}
		}
		if !b23IndexColumnMatches(schemaText(column["COLUMN_NAME"]), want[position], step.Directions[position], positionExpressions) {
			return errSessionStore
		}
	}
	return nil
}

var b23GeneratedIndexColumn = regexp.MustCompile(`^SYS_NC[0-9]+\$$`)

func b23IndexColumnMatches(actual, expected, direction string, expressions []string) bool {
	if actual == expected {
		return true
	}
	if direction != "DESC" || !b23GeneratedIndexColumn.MatchString(actual) || len(expressions) != 1 {
		return false
	}
	literal := "\"" + expected + "\""
	return expressions[0] == literal || expressions[0] == "SYS_OP_DESCEND("+literal+")"
}
