import { migrateDatabase } from './migrate-db.mjs';
import { loadKnowledgeDocsMigrator } from '../specifications/drafts/b23/knowledge-docs-migrator.mjs';

try {
  const [scope, ...args] = process.argv.slice(2);
  await migrateDatabase({ args, migrator: loadKnowledgeDocsMigrator(scope) });
} catch {
  console.error('B2.3 schema command failed. Select b21-b22 or b13-b21-b22, then --plan/--check/--apply with optional --dotenv PATH. Raw driver diagnostics are suppressed.');
  process.exitCode = 1;
}
