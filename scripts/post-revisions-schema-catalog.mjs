// 帖子修订历史（post-revisions）特性的数据库 Schema 目录同步脚本。
// 委托 `./lib/vnext-schema-catalog.mjs` 同步 3 步只读元数据（序列、修订表与保留期索引），供跨端契约校验使用。
import { syncSchemaCatalog } from './lib/vnext-schema-catalog.mjs';

syncSchemaCatalog({
  featureId: 'post-revisions',
  revision: 1,
  expectedSteps: 3,
  scope: 'Read-only metadata for the post revision sequence, history table and retention index.'
});
