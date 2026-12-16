/**
 * 通话历史数据库 Schema 与迁移登记守卫（v2）。
 * 在执行任何通话历史读取、持久化或清理前，同时确认物理数据库对象就绪以及全部 6 个 `b22-call-*` 迁移步骤已落盘记录，
 * 避免在半迁移或手工建表未登记状态下产生不一致行为。
 */
import type { Connection } from 'oracledb';
import { requireFeatureSchema } from '~/server/database/readiness';
import type { SchemaFeature } from '~/server/database/schema.mjs';
import { v2ServiceUnavailable } from '~/server/utils/auth-entry-errors';
import { v2Count } from '~/server/utils/v2';

/**
 * 断言 `call-history` 特性的物理 Schema 与 `n_schema_migrations` 中全部 6 项迁移记录均完整，否则返回 503。
 */
export async function requireRecordedCallHistory(connection: Connection): Promise<void> {
  await requireFeatureSchema(connection, 'call-history' as SchemaFeature);
  // 除物理对象检查外，还要求历史表、主被叫索引、过期索引及重放抑制表对应的 6 条迁移记录全部齐全
  const count = await v2Count(connection, `SELECT COUNT(*) AS total FROM n_schema_migrations WHERE step_id IN (
    'b22-call-history', 'b22-call-history-caller', 'b22-call-history-callee', 'b22-call-history-expiry',
    'b22-call-replay-suppression', 'b22-call-replay-suppression-expiry'
  )`);
  if (count !== 6) v2ServiceUnavailable();
}
