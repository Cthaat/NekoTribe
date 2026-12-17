// 帖子投票（post-polls）特性的数据库 Schema 目录同步脚本。
// 委托 `./lib/vnext-schema-catalog.mjs` 同步 5 步 Oracle 迁移元数据至跨端契约目录，实际 DDL 变更由 Nuxt 迁移 CLI 执行。
import { syncSchemaCatalog } from './lib/vnext-schema-catalog.mjs';

syncSchemaCatalog({
  featureId: 'post-polls',
  revision: 1,
  expectedSteps: 5,
  scope: 'Oracle metadata only. Apply post poll schema through the Nuxt migration CLI.',
});
