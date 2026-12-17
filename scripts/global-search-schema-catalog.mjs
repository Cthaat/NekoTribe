/**
 * 全局搜索历史与索引（global-search）Oracle Schema 目录同步与校验入口。
 * 委托 vnext-schema-catalog.mjs 对照 3 个预期迁移步骤，按 --write 或 --check 维护只读目录规范。
 */
import { syncSchemaCatalog } from './lib/vnext-schema-catalog.mjs';
syncSchemaCatalog({ featureId: 'global-search', revision: 1, expectedSteps: 3,
  scope: 'Read-only search history table and ordered indexes; apply only through the explicit migration CLI.' });
