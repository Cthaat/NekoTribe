import { createError } from 'h3';
import oracledb from 'oracledb';
import { logError } from '~/server/utils/logging';
import { assertSchemaReady, checkSchema, coalesceReadinessCheck, type SchemaAdapter, type SchemaFeature } from './schema.mjs';
import { legacyMigrationStepIds, verifiedB23SchemaAuthority } from './b23-authority.mjs';
import { v2ServiceUnavailable } from '../errors/v2-service-unavailable';

export function readFeatureSchemaChecks(connection:oracledb.Connection, feature:SchemaFeature) {
  return checkSchema(readOnlyAdapter(connection),feature);
}

export function readOnlyAdapter(connection:oracledb.Connection): SchemaAdapter {
  return {
    async execute(sql, binds = {}) {
      // Requests only inspect the schema and the migration ledger.
      if (!/^SELECT\b/i.test(sql.trim())) {
        throw new Error('Schema readiness must be read-only.');
      }
      const parameters: Record<string, string | number | null> = {};
      for (const [key,value] of Object.entries(binds)) {
        if (value !== null && typeof value !== 'string' && typeof value !== 'number') {
          throw new Error('Unsupported readiness bind.');
        }
        parameters[key]=value;
      }
      const result=await connection.execute<Record<string,unknown>>(
        sql,parameters,{outFormat:oracledb.OUT_FORMAT_OBJECT}
      );
      const rows = result.rows ?? [];
      if (/\bFROM\s+n_schema_migrations\b/i.test(sql)) {
        const authority = await verifiedB23SchemaAuthority();
        if (authority) {
          for (const row of rows) {
            const id = String(row.STEP_ID ?? '');
            const checksum = String(row.CHECKSUM ?? '');
            if (!Object.hasOwn(authority.migrationChecksums, id) || authority.migrationChecksums[id] !== checksum) {
              throw new Error('Recorded migration checksum drift; operator review required.');
            }
          }
          return { rows: rows.filter(row => legacyMigrationStepIds.has(String(row.STEP_ID ?? ''))) };
        }
      }
      return { rows };
    }
  };
}

export function requireFeatureSchema(
  connection: oracledb.Connection,
  feature: SchemaFeature
): Promise<void> {
  return coalesceReadinessCheck(connection, feature, () => checkFeatureSchema(connection, feature));
}

export async function requireGroupKnowledgeDocsSchema(connection: oracledb.Connection): Promise<void> {
  const authority = await verifiedB23SchemaAuthority();
  if (authority) {
    try {
      await authority.assertSchemaReady(readOnlyAdapter(connection));
      return;
    } catch {
      v2ServiceUnavailable();
    }
  }
  await requireFeatureSchema(connection, 'group-knowledge-docs');
}

async function checkFeatureSchema(
  connection: oracledb.Connection,
  feature: SchemaFeature
): Promise<void> {
  try {
    await assertSchemaReady(readOnlyAdapter(connection), feature);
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
