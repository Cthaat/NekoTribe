// Oracle 数据库 Schema 离线规划、只读巡检与在线迁移 CLI。
// 依赖 `server/database/schema.mjs` 定义的迁移步骤，支持 `--plan`（离线不连库）、`--check`（只读校验）与 `--apply`（执行变更）。
// 安全不变量：数据库连接凭据仅从环境变量或指定 `.env` 读取，驱动异常信息统一脱敏以防泄露口令或连接串。
import { existsSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { createRequire } from 'node:module';
import { parseEnv } from 'node:util';
import { applySchema, checkSchema, planSchema } from '../server/database/schema.mjs';

const defaultRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');

/**
 * 动态加载 `oracledb` 驱动。
 * 优先从项目源码根目录的依赖解析；若运行在便携式 Nuxt 产物包内，则回退到 `.output/server` 旁边的依赖树。
 */
export async function loadOracleDriver(root = defaultRoot) {
  let location;
  try {
    location = createRequire(resolve(root, 'scripts/migrate-db.mjs')).resolve('oracledb');
  } catch (error) {
    if (error.code !== 'MODULE_NOT_FOUND') throw error;
    // Portable Nuxt output/runtime images keep dependencies beside the server entry.
    location = createRequire(resolve(root, '.output/server/index.mjs')).resolve('oracledb');
  }
  return await import(pathToFileURL(location).href);
}
const defaultMigrator = { applySchema, checkSchema, planSchema };

/**
 * 执行数据库 Schema 命令（离线规划 / 只读校验 / 应用迁移）。
 * - 未指定动作时默认运行 `--plan`，不会读取 `.env` 或加载 Oracle 驱动。
 * - `--check` 模式下会在适配器层拦截所有非 `SELECT` 语句，确保绝不写入数据库。
 * - 任何连接或执行异常均被捕获并转换为不含敏感凭据的通用错误消息。
 */
export async function migrateDatabase({ args = [], env = process.env, root = defaultRoot, loadDriver, output = console.log, migrator = defaultMigrator } = {}) {
  let action; let dotenv;
  // 严格校验命令行参数：动作标志最多出现一次，`--dotenv` 必须后跟有效路径且不能重复。
  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (['--plan', '--check', '--apply'].includes(arg)) {
      if (action) throw new Error('Specify at most one schema action.');
      action = arg;
    } else if (arg === '--dotenv') {
      if (dotenv !== undefined || typeof args[i + 1] !== 'string' || !args[i + 1].trim() || args[i + 1].startsWith('--')) throw new Error('Specify --dotenv once with a file path.');
      dotenv = args[++i];
    } else throw new Error('Use --plan, --check or --apply with optional --dotenv PATH; credentials belong in environment configuration.');
  }
  const mode = action ?? '--plan';
  // 离线规划模式直接输出静态迁移步骤，跳过环境配置读取与数据库建连。
  if (mode === '--plan') { const plan = migrator.planSchema(); output(JSON.stringify({ mode: 'offline-plan', plan })); return plan; }
  // Only an explicit connected command reads .env or loads the Oracle driver.
  const envPath = resolve(root, dotenv ?? '.env');
  if (dotenv !== undefined && !existsSync(envPath)) throw new Error('The requested environment file does not exist.');
  // 合并 `.env` 与进程环境变量，进程显式传入的 `env` 优先级更高，并兼容 `NUXT_` 前缀配置。
  const config = { ...(existsSync(envPath) ? parseEnv(readFileSync(envPath, 'utf8')) : {}), ...env };
  const get = name => config[`NUXT_${name}`] ?? config[name];
  const user = get('ORACLE_USER'); const password = get('ORACLE_PASSWORD');
  const host = get('ORACLE_HOST'); const port = get('ORACLE_PORT');
  const service = get('ORACLE_SERVICE_NAME');
  if (![user, password, host, port, service].every(v => typeof v === 'string' && v.length > 0)) throw new Error('Oracle environment configuration is incomplete.');
  let connection;
  try {
    const imported = await (loadDriver ? loadDriver() : loadOracleDriver(root)); const driver = imported.default ?? imported;
    connection = await driver.getConnection({ user, password, connectString: `${host}:${port}/${service}` });
    const adapter = {
      async execute(sql, binds = {}) {
        // `--check` 模式强制只读保护，防止误执行 DDL/DML。
        if (mode === '--check' && !/^SELECT\b/i.test(sql.trim())) throw new Error('Check mode is read-only.');
        // 将迁移层约定的 `{ out: 'number' }` 占位对象转换为 `oracledb` 的数值输出绑定参数。
        const parameters = Object.fromEntries(Object.entries(binds).map(([key, value]) => [key,
          value && typeof value === 'object' && value.out === 'number' ? { dir: driver.BIND_OUT, type: driver.NUMBER } : value
        ]));
        return await connection.execute(sql, parameters, { outFormat: driver.OUT_FORMAT_OBJECT, autoCommit: true });
      }
    };
    const result = mode === '--check' ? await migrator.checkSchema(adapter) : await migrator.applySchema(adapter);
    output(JSON.stringify({ mode: mode.slice(2), result }));
    // 巡检模式下只要存在尚未就绪的步骤即判定失败，供 CI/发布门禁阻断。
    if (mode === '--check' && result.some(step => step.status !== 'ready')) throw new Error('Database schema check failed.');
    return result;
  } catch {
    // Driver failures may echo passwords/connect strings. Suppress their raw messages.
    throw new Error('Database migration/check failed; no failed step was marked successful. Review the schema using a secure administrator session.');
  } finally {
    if (connection) {
      try { await connection.close(); }
      catch { throw new Error('Database connection cleanup failed.'); }
    }
  }
}
// 仅在作为独立 CLI 脚本直接执行时解析 `process.argv`，被单测或其他脚本导入时不产生副作用。
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try { await migrateDatabase({ args: process.argv.slice(2) }); }
  catch { console.error('Schema command failed. Use --plan/--check/--apply with optional --dotenv PATH and verify environment, schema compatibility and migration lock permissions. Raw driver diagnostics are suppressed.'); process.exitCode = 1; }
}
