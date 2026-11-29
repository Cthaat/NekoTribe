import type { Connection } from 'oracledb';
import { requireFeatureSchema } from '~/server/database/readiness';
import type { SchemaFeature } from '~/server/database/schema.mjs';
import { v2ServiceUnavailable } from '~/server/utils/auth-entry-errors';
import { v2Count } from '~/server/utils/v2';

export async function requireRecordedCallHistory(connection: Connection): Promise<void> {
  await requireFeatureSchema(connection, 'call-history' as SchemaFeature);
  const count = await v2Count(connection, `SELECT COUNT(*) AS total FROM n_schema_migrations WHERE step_id IN (
    'b22-call-history', 'b22-call-history-caller', 'b22-call-history-callee', 'b22-call-history-expiry',
    'b22-call-replay-suppression', 'b22-call-replay-suppression-expiry'
  )`);
  if (count !== 6) v2ServiceUnavailable();
}
