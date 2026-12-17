// 个人主页置顶帖（profile-pinned-post）特性的数据库 Schema 目录同步脚本。
// 委托 `./lib/vnext-schema-catalog.mjs` 同步 1 步 Oracle 迁移元数据至跨端契约目录，实际 DDL 变更由 Nuxt 迁移 CLI 执行。
import { syncSchemaCatalog } from './lib/vnext-schema-catalog.mjs';

syncSchemaCatalog({
  featureId: 'profile-pinned-post',
  revision: 1,
  expectedSteps: 1,
  scope: 'Oracle metadata only. Apply the profile pinned post schema through the Nuxt migration CLI.',
});
