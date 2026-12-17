// B2.3 知识文档（Knowledge Docs）阶段性数据库迁移 CLI 包装脚本。
// 首个位置参数指定迁移范围（b21-b22 或 b13-b21-b22），加载对应定制迁移器后转交通用 migrateDatabase 执行；
// 失败时故意屏蔽底层 Oracle 驱动原始错误文本，避免输出敏感凭据或内部库结构细节。
import { migrateDatabase } from './migrate-db.mjs';
import { loadKnowledgeDocsMigrator } from '../specifications/drafts/b23/knowledge-docs-migrator.mjs';

try {
  const [scope, ...args] = process.argv.slice(2);
  await migrateDatabase({ args, migrator: loadKnowledgeDocsMigrator(scope) });
} catch {
  console.error('B2.3 schema command failed. Select b21-b22 or b13-b21-b22, then --plan/--check/--apply with optional --dotenv PATH. Raw driver diagnostics are suppressed.');
  process.exitCode = 1;
}
