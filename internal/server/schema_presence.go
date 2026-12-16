// schema_presence.go 实现可选特性数据库对象与迁移台账（N_SCHEMA_MIGRATIONS）的存在性探测。
// 供渐进式/可选迁移的特性在启用前判断目标对象是否已部署、是否被 PUBLIC 同义词遮蔽以及台账中是否已登记相关步骤。
package server

import (
	"context"
	"database/sql"
	"encoding/json"

	"github.com/Cthaat/NekoTribe/backend-go/contracts"
)

// optionalSchemaPresenceSQL 构造同时探测当前用户对象与 PUBLIC 同义词的 SQL，并自动纳入迁移台账表 N_SCHEMA_MIGRATIONS。
// The caller supplies a fixed SQL list of uppercase object names. A public
// synonym can resolve even when there is no object in the current schema.
func optionalSchemaPresenceSQL(names string) string {
	names = "('N_SCHEMA_MIGRATIONS'," + names + ")"
	return `SELECT object_name, object_type FROM user_objects WHERE object_name IN ` + names +
		` UNION ALL SELECT synonym_name, 'PUBLIC SYNONYM' FROM all_synonyms
WHERE owner='PUBLIC' AND synonym_name IN ` + names
}

// optionalSchemaPresence 探测可选特性的数据库对象列表及台账登记状态。
// 返回值依次为：探测到的特性对象行集合、台账中是否匹配到 ledgerPattern 记录、以及结构异常错误。
func optionalSchemaPresence(ctx context.Context, q schemaQueryer, query, ledgerPattern string) ([]schemaRow, bool, error) {
	// 必须保证当前连接用户与 CURRENT_SCHEMA 一致，避免读取到错误 schema 的字典视图。
	if !schemaOwnerMatches(ctx, q) {
		return nil, false, errSessionStore
	}
	objects, err := schemaRows(ctx, q, query)
	if err != nil {
		return nil, false, errSessionStore
	}
	// 将 N_SCHEMA_MIGRATIONS 从特性对象中分离，并拒绝重复定义或非表类型（如 PUBLIC 同义词遮蔽）。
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
	// 未部署迁移台账表时直接返回对象列表，交由调用方判断按“未部署”还是“部分部署”处理。
	if !ledger {
		return feature, false, nil
	}
	// 复用标准台账定义校验 N_SCHEMA_MIGRATIONS 表结构，再按步骤前缀查询是否已登记该特性迁移。
	var catalog schemaCatalog
	if json.Unmarshal(contracts.PostMarkdownSchemaCatalog, &catalog) != nil ||
		checkSchemaTable(ctx, q, catalog.Ledger) != nil {
		return nil, false, errSessionStore
	}
	steps, err := schemaRows(ctx, q, `SELECT step_id FROM n_schema_migrations WHERE step_id LIKE :pattern`, sql.Named("pattern", ledgerPattern))
	return feature, len(steps) > 0, err
}
