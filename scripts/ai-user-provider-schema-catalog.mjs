// 个人 AI 提供商配置（ai-user-provider）表结构契约目录同步脚本。
// 委托通用工具 scripts/lib/vnext-schema-catalog.mjs 根据 --write / --check 生成或校验只读 schema 目录，
// 锁定 1 个迁移步骤并允许跨后端在缺失迁移账本表时仅按实际表结构就绪校验。
import { syncSchemaCatalog } from './lib/vnext-schema-catalog.mjs';

syncSchemaCatalog({featureId:'ai-user-provider',revision:1,expectedSteps:1,
  scope:'Read-only personal AI provider schema. A missing ledger is allowed.'});
