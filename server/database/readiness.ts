import { createError } from 'h3';
import oracledb from 'oracledb';
import { logError } from '~/server/utils/logging';
import { assertSchemaReady, checkSchema, coalesceReadinessCheck, type SchemaAdapter, type SchemaFeature } from './schema.mjs';

export function readFeatureSchemaChecks(connection:oracledb.Connection, feature:SchemaFeature) {
  return checkSchema(readOnlyAdapter(connection),feature);
}

export function readOnlyAdapter(connection:oracledb.Connection): SchemaAdapter {
  return {
    async execute(sql, binds = {}) {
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
      return {rows:result.rows ?? []};
    }
  };
}

export function requireFeatureSchema(
  connection: oracledb.Connection,
  feature: SchemaFeature
): Promise<void> {
  return coalesceReadinessCheck(connection, feature, () => checkFeatureSchema(connection, feature));
}

async function checkFeatureSchema(
  connection: oracledb.Connection,
  feature: SchemaFeature
): Promise<void> {
  try {
    await assertSchemaReady(readOnlyAdapter(connection),feature);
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
