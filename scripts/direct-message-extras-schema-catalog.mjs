/**
 * 私信扩展功能（direct-message-extras）Oracle Schema 目录生成与校验入口。
 * 委托 vnext-schema-catalog.mjs 对照源码中的 3 个迁移步骤，按 --write 或 --check 同步/校验只读目录规范。
 */
import { syncSchemaCatalog } from './lib/vnext-schema-catalog.mjs';

syncSchemaCatalog({featureId:'direct-message-extras',revision:1,expectedSteps:3,
  scope:'Read-only direct message extras schema. A missing ledger is allowed.'});
