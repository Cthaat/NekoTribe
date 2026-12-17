// 书签合集（bookmark-collections）Oracle 数据库结构契约目录同步脚本。
// 委托 scripts/lib/vnext-schema-catalog.mjs 根据 --write / --check 同步或校验表、序列及索引的只读元数据（锁定 5 步）。
import { syncSchemaCatalog } from './lib/vnext-schema-catalog.mjs';

syncSchemaCatalog({
  featureId: 'bookmark-collections',
  revision: 1,
  expectedSteps: 5,
  scope: 'Oracle metadata only. Apply bookmark collection tables, sequence, and owner/item indexes through the Nuxt migration CLI.',
});
