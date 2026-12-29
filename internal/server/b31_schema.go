package server

import (
	"encoding/json"
	"slices"
	"strings"
)

func validB31Catalog(catalog schemaCatalog) bool {
	if catalog.ID != "B31-PERSISTENCE-SCHEMA-CATALOG" || catalog.Feature.ID != "b31-persistence" ||
		catalog.Revision != 4 || len(catalog.Feature.Steps) != 18 || len(catalog.MigrationChecksums) != unifiedMigrationCount ||
		len(catalog.RelatedFeatures) != 2 {
		return false
	}
	knowledge, push := catalog.RelatedFeatures[0], catalog.RelatedFeatures[1]
	if knowledge.ID != "knowledge-index-outbox" || len(knowledge.Steps) != 3 ||
		push.ID != "push-delivery" || len(push.Steps) != 7 {
		return false
	}
	for _, feature := range catalog.RelatedFeatures {
		for _, step := range feature.Steps {
			if catalog.MigrationChecksums[step.ID] == "" {
				return false
			}
		}
	}
	platform, token := push.Steps[0], push.Steps[1]
	return platform.ID == "p4-d3-push-platform-v1" && platform.Kind == "column" &&
		len(platform.Constraints) == 1 && platform.Constraints[0].Type == "C" &&
		normalizeSchemaExpression(platform.Constraints[0].Expression) == normalizeSchemaExpression("platform IN ('web_push','fcm','apns')") &&
		token.ID == "p4-d3-push-device-token-v1" && token.Kind == "column"
}

// The ledger keeps the original CREATE TABLE and all four ALTERs. Check the
// resulting table once, without mutating the catalog or requiring both CHECKs.
func b31ReadinessSteps(steps []schemaStep) ([]schemaStep, error) {
	const table = "N_ACCOUNT_EXPORT_JOBS"
	const status = "CK_EXPORT_JOBS_STATUS"
	if len(steps) != 18 {
		return nil, errSessionStore
	}
	result := slices.Clone(steps[:14])
	i := slices.IndexFunc(result, func(s schemaStep) bool { return s.Kind == "table" && s.Table == table })
	if i < 0 {
		return nil, errSessionStore
	}
	base := &result[i]
	var columns []schemaColumn
	if json.Unmarshal(base.Columns, &columns) != nil || len(columns) == 0 {
		return nil, errSessionStore
	}
	for offset, name := range []string{"ATTEMPT_COUNT", "LAST_ERROR_CODE", "FAILED_AT"} {
		step := steps[14+offset]
		var added []schemaColumn
		if step.Kind != "column" || step.Table != table || step.Name != table+"."+name ||
			len(step.Constraints) != 0 || json.Unmarshal(step.Columns, &added) != nil || len(added) != 1 || added[0].Name != name {
			return nil, errSessionStore
		}
		columns = append(columns, added[0])
	}
	replacement := steps[17]
	if replacement.ID != "p4-d1-export-status-failed-v1" || replacement.Kind != "constraint" ||
		replacement.Table != table || replacement.Name != status || len(replacement.Constraints) != 1 {
		return nil, errSessionStore
	}
	next := replacement.Constraints[0]
	j := slices.IndexFunc(base.Constraints, func(c schemaConstraint) bool { return c.Name == status && c.Type == "C" })
	if j < 0 || next.Name != status || next.Type != "C" || next.LegacyExpression == "" ||
		replacement.PreviousExpression != next.LegacyExpression || base.Constraints[j].Expression != next.LegacyExpression ||
		normalizeSchemaExpression(next.Expression) != normalizeSchemaExpression("status IN ('pending','running','ready','expired','failed')") {
		return nil, errSessionStore
	}
	base.Constraints = slices.Clone(base.Constraints)
	base.Constraints[j] = next
	var err error
	base.Columns, err = json.Marshal(columns)
	return result, err
}

// Wave 4 catalogs publish "COLUMN DESC" while the Oracle index checker uses parallel
// name and direction arrays. Adapt the embedded contract without changing it.
func inlineDirectionalIndex(step schemaStep) (schemaStep, error) {
	var keys []string
	if len(step.Directions) != 0 || json.Unmarshal(step.Columns, &keys) != nil || len(keys) == 0 {
		return schemaStep{}, errSessionStore
	}
	for i, key := range keys {
		parts := strings.Fields(key)
		if len(parts) != 2 || (parts[1] != "ASC" && parts[1] != "DESC") {
			return schemaStep{}, errSessionStore
		}
		keys[i] = parts[0]
		step.Directions = append(step.Directions, parts[1])
	}
	columns, err := json.Marshal(keys)
	if err != nil {
		return schemaStep{}, err
	}
	if step.Name == "UQ_PUSH_ENDPOINT" || step.Name == "UQ_PUSH_DEVICE_TOKEN" {
		if step.Table != "N_PUSH_SUBSCRIPTIONS" || len(keys) != 1 || keys[0] != strings.TrimPrefix(step.Name, "UQ_PUSH_") || step.Directions[0] != "ASC" {
			return schemaStep{}, errSessionStore
		}
		step.Unique = true
	}
	step.Columns = columns
	return step, nil
}
