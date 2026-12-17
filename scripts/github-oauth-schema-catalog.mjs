/**
 * GitHub OAuth 功能（github-oauth）Oracle Schema 目录同步与校验入口。
 * 委托 vnext-schema-catalog.mjs 对照 3 个预期迁移步骤，按 --write 或 --check 维护只读元数据目录。
 */
import { syncSchemaCatalog } from './lib/vnext-schema-catalog.mjs';

syncSchemaCatalog({
  featureId: 'github-oauth',
  revision: 1,
  expectedSteps: 3,
  scope: 'Oracle metadata only. Apply GitHub OAuth links and flow state through the Nuxt migration CLI.',
});
