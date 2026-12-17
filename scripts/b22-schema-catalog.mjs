// B2.2 实时通信增强特性（chat-threads 与 call-history）的数据库结构契约目录同步脚本。
// 委托 scripts/lib/vnext-schema-catalog.mjs 根据 --write / --check 分别同步两项特性的只读元数据，
// 通过锁定 expectedSteps 防止迁移步骤增删后遗漏更新跨后端共享目录与修订号。
import { syncSchemaCatalog } from './lib/vnext-schema-catalog.mjs';

syncSchemaCatalog({
  featureId: 'chat-threads',
  revision: 1,
  expectedSteps: 2,
  scope: 'Read-only metadata for the optional channel thread root and roster index.',
});
syncSchemaCatalog({
  featureId: 'call-history',
  revision: 2,
  expectedSteps: 6,
  scope: 'Read-only metadata for terminal participant call history, replay suppression and retention indexes.',
});
