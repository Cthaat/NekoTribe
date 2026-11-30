import { createError } from 'h3';
import oracledb from 'oracledb';
import { logError } from '~/server/utils/logging';
import { assertSchemaReady, coalesceReadinessCheck, verifiedB23SchemaAuthority, type SchemaAdapter, type SchemaFeature } from './schema.mjs';
import { v2ServiceUnavailable } from '~/server/utils/auth-entry-errors';

export function requireFeatureSchema(
  connection: oracledb.Connection,
  feature: SchemaFeature
): Promise<void> {
  return coalesceReadinessCheck(connection, feature, () => checkFeatureSchema(connection, feature));
}

function readOnlySchemaAdapter(connection: oracledb.Connection): SchemaAdapter {
  return {
    async execute(sql, binds = {}) {
      // Requests only inspect the schema and the migration ledger.
      if (!/^SELECT\b/i.test(sql.trim())) throw new Error('Schema readiness must be read-only.');
      const parameters: Record<string, string | number | null> = {};
      for (const [key, value] of Object.entries(binds)) {
        if (value !== null && typeof value !== 'string' && typeof value !== 'number') {
          throw new Error('Unsupported readiness bind.');
        }
        parameters[key] = value;
      }
      const result = await connection.execute<Record<string, unknown>>(
        sql, parameters, { outFormat: oracledb.OUT_FORMAT_OBJECT });
      return { rows: result.rows ?? [] };
    }
  };
}

export async function requireGroupKnowledgeDocsSchema(connection: oracledb.Connection): Promise<void> {
  try {
    const authority = await verifiedB23SchemaAuthority();
    if (!authority) v2ServiceUnavailable();
    await authority.assertSchemaReady(readOnlySchemaAdapter(connection));
  } catch {
    v2ServiceUnavailable();
  }
}

async function checkFeatureSchema(
  connection: oracledb.Connection,
  feature: SchemaFeature
): Promise<void> {
  try {
    await assertSchemaReady(readOnlySchemaAdapter(connection), feature);
  } catch {
    logError('database:schema:not-ready', { feature, action: 'Run the explicit schema migration check.' });
    // Do not leak Oracle SQL, identifiers, connection values or driver messages.
    throw createError({
      statusCode: 503,
      statusMessage: 'Service temporarily unavailable',
      data: {
        code: 50301,
        message: '服务暂不可用，请稍后重试。',
        data: null,
        meta: null
      }
    });
  }
}
