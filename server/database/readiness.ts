// 请求期的 Oracle 数据库模式就绪检查门面。
// 将 oracledb.Connection 封装为严格只读的 SchemaAdapter，在单连接上合并并发特性检查，
// 并将底层模式缺失/校验和漂移异常脱敏为 HTTP 503（50301），避免向客户端泄露数据库对象名或驱动信息。
import { createError } from 'h3';
import oracledb from 'oracledb';
import { logError } from '~/server/utils/logging';
import { assertSchemaReady, checkSchema, coalesceReadinessCheck, type SchemaAdapter, type SchemaFeature } from './schema.mjs';
import { legacyMigrationStepIds, verifiedB23SchemaAuthority } from './b23-authority.mjs';
import { v2ServiceUnavailable } from '../utils/v2-service-unavailable';

// 以只读方式读取指定数据库特性下所有迁移步骤的检查状态列表。
export function readFeatureSchemaChecks(connection:oracledb.Connection, feature:SchemaFeature) {
  return checkSchema(readOnlyAdapter(connection),feature);
}

// 构造严格只读的 SchemaAdapter：仅允许 SELECT 语句与基础标量绑定；
// 若启用了 B2.3 权威源且正在读取迁移账本表，会额外用权威校验和校验全表记录并裁剪为本地遗留步骤集合。
export function readOnlyAdapter(connection:oracledb.Connection): SchemaAdapter {
  return {
    async execute(sql, binds = {}) {
      // Requests only inspect the schema and the migration ledger.
      // 强制拦截任何非 SELECT 语句，杜绝请求期就绪探测意外执行 DDL/DML。
      if (!/^SELECT\b/i.test(sql.trim())) {
        throw new Error('Schema readiness must be read-only.');
      }
      // 校验绑定参数仅包含 string / number / null，拒绝复杂对象或出参绑定。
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
      // 当查询迁移账本表且存在 B2.3 权威源时，先以权威校验和覆盖校验含 B2.3 在内的全部账本记录，
      // 再过滤仅透出本地遗留步骤，使旧版 schema.mjs 不会将 B2.3 新增步骤误判为未知漂移。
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

// 断言指定特性的数据库结构已就绪，并在同一连接上合并并发中的重复检查。
export function requireFeatureSchema(
  connection: oracledb.Connection,
  feature: SchemaFeature
): Promise<void> {
  return coalesceReadinessCheck(connection, feature, () => checkFeatureSchema(connection, feature));
}

// 断言 B2.3 群组知识文档相关的数据库结构已就绪；未挂载权威源或断言失败时统一抛出脱敏 503。
export async function requireGroupKnowledgeDocsSchema(connection: oracledb.Connection): Promise<void> {
  try {
    const authority = await verifiedB23SchemaAuthority();
    if (!authority) v2ServiceUnavailable();
    await authority.assertSchemaReady(readOnlyAdapter(connection));
  } catch {
    v2ServiceUnavailable();
  }
}

// 内部执行单次特性就绪断言：失败时记录脱敏日志并抛出标准 50301 服务暂不可用错误。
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
