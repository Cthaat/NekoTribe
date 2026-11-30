package server

import (
	"context"
	"database/sql"
	"encoding/json"
	"strings"

	"github.com/Cthaat/NekoTribe/backend-go/contracts"
)

// The caller supplies a fixed SQL list of uppercase object names. A public
// synonym can resolve even when there is no object in the current schema.
func optionalSchemaPresenceSQL(names string) string {
	names = "('N_SCHEMA_MIGRATIONS'," + names + ")"
	return `SELECT object_name, object_type FROM user_objects WHERE object_name IN ` + names +
		` UNION ALL SELECT synonym_name, 'PUBLIC SYNONYM' FROM all_synonyms
WHERE owner='PUBLIC' AND synonym_name IN ` + names
}

func optionalSchemaPresence(ctx context.Context, q schemaQueryer, query, ledgerPattern string) ([]schemaRow, bool, error) {
	if !schemaOwnerMatches(ctx, q) {
		return nil, false, errSessionStore
	}
	objects, err := schemaRows(ctx, q, query)
	if err != nil {
		return nil, false, errSessionStore
	}
	var feature []schemaRow
	ledger := false
	for _, object := range objects {
		if schemaText(object["OBJECT_NAME"]) == "N_SCHEMA_MIGRATIONS" {
			if ledger || schemaText(object["OBJECT_TYPE"]) != "TABLE" {
				return nil, false, errSessionStore
			}
			ledger = true
		} else {
			feature = append(feature, object)
		}
	}
	if !ledger {
		return feature, false, nil
	}
	if choice := selectedSchemaCatalog(ctx); choice != nil {
		records, err := choice.ledger(ctx, q, false)
		if err != nil {
			return nil, false, err
		}
		prefix := strings.TrimSuffix(ledgerPattern, "%")
		for id := range records {
			if strings.HasPrefix(id, prefix) {
				return feature, true, nil
			}
		}
		return feature, false, nil
	}
	var catalog schemaCatalog
	if json.Unmarshal(contracts.PostMarkdownSchemaCatalog, &catalog) != nil ||
		checkSchemaTable(ctx, q, catalog.Ledger) != nil {
		return nil, false, errSessionStore
	}
	steps, err := schemaRows(ctx, q, `SELECT step_id FROM n_schema_migrations WHERE step_id LIKE :pattern`, sql.Named("pattern", ledgerPattern))
	return feature, len(steps) > 0, err
}
