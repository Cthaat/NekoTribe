package server

import (
	"encoding/json"
	"strings"
)

func validB31Catalog(catalog schemaCatalog) bool {
	return catalog.ID == "B31-PERSISTENCE-SCHEMA-CATALOG" && catalog.Feature.ID == "b31-persistence" &&
		catalog.Revision == 2 && len(catalog.Feature.Steps) == 14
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
	if step.Name == "UQ_PUSH_ENDPOINT" {
		if step.Table != "N_PUSH_SUBSCRIPTIONS" || len(keys) != 1 || keys[0] != "ENDPOINT" || step.Directions[0] != "ASC" {
			return schemaStep{}, errSessionStore
		}
		step.Unique = true
	}
	step.Columns = columns
	return step, nil
}
