/**
 * Oracle 数据库基线初始化工具。
 * 提供两种入口：默认固定基线初始化（ORCLPDB1/NEKO_APP/N_USERS，支持直连或 docker exec 容器内执行）
 * 以及 --schema-only 模式（从私有 dotenv 读取应用用户凭据并向空 Schema 导入 data/nekotribe-schema-only.sql）。
 * 全程静默抑制 SQLPlus 输出，避免连接失败时意外回显包含口令的 CONNECT 语句。
 */
import { spawnSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { isIP } from 'node:net';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseEnv } from 'node:util';

// 仓库根目录、SQLPlus 遇错回滚退出指令及用于判定固定基线是否已被占用的查询片段
const rootDirectory = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const sqlSettings = 'WHENEVER OSERROR EXIT FAILURE ROLLBACK\nWHENEVER SQLERROR EXIT FAILURE ROLLBACK\nSET ECHO OFF VERIFY OFF DEFINE OFF FEEDBACK OFF HEADING OFF PAGESIZE 0\n';
const occupied = `(SELECT COUNT(*) FROM dba_users WHERE username IN ('NEKO_APP','NEKO_ADMIN','NEKO_READONLY')) + (SELECT COUNT(*) FROM dba_tablespaces WHERE tablespace_name IN ('NEKO_DATA','NEKO_INDEX','NEKO_TEMP'))`;

/**
 * 私有环境空 Schema 基线初始化（--schema-only --dotenv PATH）。
 * 要求显式设置 DB_INIT_ALLOW_EMPTY=true，禁止使用 SYS/SYSTEM 账户，校验连接与 IPv6 地址合法性，
 * 并通过剥离密码环境变量的 sqlplus 子进程导入 schema-only SQL 后核对单次 NEKO_SCHEMA_CREATED 标记。
 */
export function initializeSchemaOnly({ args, root = rootDirectory, env = process.env, run = spawnSync } = {}) {
  if (args?.length !== 2 || args[0] !== '--dotenv' || typeof args[1] !== 'string' ||
      !args[1].trim() || args[1].startsWith('--')) {
    throw new Error('Use --schema-only --dotenv PATH with a private environment file.');
  }
  const path = resolve(root, args[1]);
  if (!existsSync(path)) throw new Error('The requested environment file does not exist.');
  const config = { ...parseEnv(readFileSync(path, 'utf8')), ...env };
  if (config.DB_INIT_ALLOW_EMPTY !== 'true') throw new Error('Set DB_INIT_ALLOW_EMPTY=true explicitly for a new, empty schema.');
  // 优先读取 NUXT_ORACLE_* 前缀配置，回落到 ORACLE_* 前缀
  const get = key => config[`NUXT_ORACLE_${key}`] ?? config[`ORACLE_${key}`] ?? '';
  const user = get('USER');
  const password = get('PASSWORD');
  const host = get('HOST');
  const port = get('PORT');
  const service = get('SERVICE_NAME');
  // 严格限制标识符与密码字符集（阻断双引号/控制字符注入 SQLPlus），并禁止用特权账号执行仅表结构脚本
  if (!/^[A-Za-z][A-Za-z0-9_$#]{0,127}$/.test(user) || /^(?:sys|system)$/i.test(user) ||
      !password || /["\u0000-\u001f\u007f]/.test(password) ||
      !/^[A-Za-z0-9][A-Za-z0-9._$#-]*$/.test(service) || !/^\d{1,5}$/.test(port) || Number(port) < 1 || Number(port) > 65535) {
    throw new Error('Invalid schema owner, password, port or service configuration.');
  }
  // 兼容带方括号或裸 IPv6 地址，以及普通主机名/IPv4
  const bareHost = host.replace(/^\[([^\]]+)\]$/, '$1');
  const ipv6 = isIP(bareHost) === 6;
  if (!ipv6 && !/^[A-Za-z0-9][A-Za-z0-9.-]*$/.test(host)) {
    throw new Error('Invalid Oracle host configuration.');
  }
  const address = ipv6 ? `[${bareHost}]` : host;
  const sqlFile = resolve(root, 'data/nekotribe-schema-only.sql');
  if (!existsSync(sqlFile) || /["\u0000-\u001f\u007f]/.test(sqlFile)) throw new Error('The schema-only SQL file is missing or invalid.');

  // 强制 AL32UTF8 客户端字符集并从子进程环境剔除明文密码变量，仅经 stdin 传递连接命令
  const childEnv = { ...env, NLS_LANG: 'AMERICAN_AMERICA.AL32UTF8' };
  for (const key of ['ORACLE_PASSWORD', 'NUXT_ORACLE_PASSWORD', 'ORACLE_PWD']) delete childEnv[key];
  const input = [
    'WHENEVER OSERROR EXIT FAILURE ROLLBACK',
    'WHENEVER SQLERROR EXIT FAILURE ROLLBACK',
    'SET ECHO OFF', 'SET VERIFY OFF', 'SET DEFINE OFF', 'SET FEEDBACK OFF', 'SET HEADING OFF', 'SET PAGESIZE 0',
    `CONNECT ${user}/"${password}"@//${address}:${port}/${service}`,
    `@"${sqlFile}"`,
    "SELECT 'NEKO_SCHEMA_CREATED' FROM dual;",
    'EXIT SUCCESS', '',
  ].join('\n');
  let result;
  try {
    result = run('sqlplus', ['-L', '-s', '/nolog'], { cwd: root, env: childEnv, input, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, windowsHide: true });
  } catch {
    throw new Error('SQLPlus failed; schema initialization stopped (SQL output suppressed).');
  }
  // 必须精确捕获到 1 行完成标记且标准输出/错误中不含任何 Oracle/SQLPlus/TNS 错误码
  const markers = (result.stdout ?? '').split(/\r?\n/).filter(line => line.trim() === 'NEKO_SCHEMA_CREATED');
  if (result.error || result.status !== 0 || markers.length !== 1 ||
      /(?:ORA-|SP2-|TNS-)\d{4,5}/.test(`${result.stdout ?? ''}\n${result.stderr ?? ''}`)) {
    throw new Error('SQLPlus did not confirm schema initialization (SQL output suppressed).');
  }
  console.log('Schema-only baseline applied. Run the shared incremental migrations next.');
}

/**
 * 固定基线数据库初始化（面向 ORCLPDB1 / NEKO_APP / N_USERS）。
 * 若设置 ORACLE_CONTAINER_NAME 则通过 docker exec 与本地 OS 认证执行，否则走远程 SYSDBA 直连；
 * 先检测目标库状态（EXISTING 幂等跳过、BLOCKED 拒绝、EMPTY 需显式 DB_INIT_ALLOW_EMPTY=true），
 * 并在导入前于同一会话内二次断言空库以降低并发初始化竞态风险。
 */
export function initializeDatabase({ root = rootDirectory, env = process.env, run = spawnSync } = {}) {
  const envFile = resolve(root, '.env');
  const config = { ...(existsSync(envFile) ? parseEnv(readFileSync(envFile, 'utf8')) : {}), ...env };
  // 锁定固定基线对象名，防止脚本被误用于非预期 PDB 或 Schema
  for (const [key, expected] of Object.entries({ ORACLE_PDB_NAME: 'ORCLPDB1', ORACLE_SERVICE_NAME: 'ORCLPDB1', DB_INIT_SCHEMA: 'NEKO_APP', ORACLE_USER: 'NEKO_APP', DB_INIT_CHECK_TABLE: 'N_USERS' })) {
    if (config[key] && config[key].toUpperCase() !== expected) throw new Error(`${key} must be ${expected} for this fixed baseline.`);
  }
  const sqlFile = resolve(root, config.SQL_FILE || 'data/neko_tribe-oracle-v2.sql');
  if (!existsSync(sqlFile)) throw new Error('Baseline SQL file not found.');
  if (/["\r\n]/.test(sqlFile)) throw new Error('Unsupported SQL filename.');
  const container = config.ORACLE_CONTAINER_NAME;
  const sid = config.ORACLE_SYS_SERVICE_NAME || 'ORCLCDB';
  if (!/^[A-Za-z][A-Za-z0-9_$#]*$/.test(sid)) throw new Error('Invalid Oracle SID/service.');
  // 统一执行外部命令并检查返回码与 Oracle 错误前缀，失败时隐藏原始 SQL 输出
  function checked(command, args, input) {
    const result = run(command, args, { cwd: root, env: config, input, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024, windowsHide: true });
    // Never echo SQLPlus output: it can contain a failed CONNECT command/password.
    if (result.error || result.status !== 0 || /(?:ORA-|SP2-|TNS-)\d{4,5}/.test(result.stdout || '')) throw new Error(`${command} failed; initialization stopped (SQL output suppressed).`);
    return result.stdout || '';
  }
  // 根据是否指定容器名选择容器内免密 SYSDBA 认证或远程 SYS 口令连接
  let connect;
  if (container) {
    if (!/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(container)) throw new Error('Invalid container name.');
    connect = 'CONNECT / AS SYSDBA\n';
  } else {
    for (const key of ['ORACLE_HOST', 'ORACLE_PORT', 'ORACLE_PWD']) if (!config[key]) throw new Error(`${key} is required; set ORACLE_CONTAINER_NAME explicitly for container execution.`);
    if (!/^[A-Za-z0-9_.:-]+$/.test(config.ORACLE_HOST) || !/^\d+$/.test(config.ORACLE_PORT) || /["\r\n]/.test(config.ORACLE_PWD)) throw new Error('Unsupported Oracle connection value; passwords cannot contain double quotes or line breaks.');
    connect = `CONNECT sys/"${config.ORACLE_PWD}"@//${config.ORACLE_HOST}:${config.ORACLE_PORT}/${sid} AS SYSDBA\n`;
  }
  const prefix = sqlSettings + connect + 'ALTER SESSION SET CONTAINER = ORCLPDB1;\n';
  const execute = sql => container
    ? checked('docker', ['exec', '-i', '-e', `ORACLE_SID=${sid}`, container, 'sqlplus', '-L', '-s', '/nolog'], sql)
    : checked('sqlplus', ['-L', '-s', '/nolog'], sql);
  // 第一阶段只读状态探测：区分 EXISTING（已有 N_USERS）、EMPTY（零占用）与 BLOCKED（部分残留）
  const output = execute(prefix + `SELECT 'NEKO_STATE:' || CASE WHEN EXISTS (SELECT 1 FROM dba_tables WHERE owner='NEKO_APP' AND table_name='N_USERS') THEN 'EXISTING' WHEN (${occupied})=0 THEN 'EMPTY' ELSE 'BLOCKED' END FROM dual;\nEXIT;\n`);
  const states = output.split(/\r?\n/).map(line => line.trim()).filter(line => line.startsWith('NEKO_STATE:'));
  if (states.length !== 1) throw new Error('Cannot determine target state; no SQL executed.');
  if (states[0] === 'NEKO_STATE:EXISTING') { console.log('Existing N_USERS marker found; skipping baseline (not a schema completeness check).'); return; }
  if (states[0] !== 'NEKO_STATE:EMPTY') throw new Error('Target contains baseline users/tablespaces; refusing initialization.');
  if (config.DB_INIT_ALLOW_EMPTY !== 'true') throw new Error('Empty target: set DB_INIT_ALLOW_EMPTY=true explicitly to initialize.');
  // 容器模式下先将基线 SQL 复制进容器临时目录，并在 finally 中确保删除临时副本
  const target = container ? `/tmp/nekotribe-init-${process.pid}.sql` : sqlFile;
  if (container) checked('docker', ['cp', sqlFile, `${container}:${target}`]);
  try {
    execute(prefix + `DECLARE n NUMBER; BEGIN SELECT ${occupied} INTO n FROM dual; IF n <> 0 THEN RAISE_APPLICATION_ERROR(-20001,'Target is not empty'); END IF; END;\n/\n@"${target}"\nEXIT;\n`);
  } finally {
    if (container) checked('docker', ['exec', container, 'rm', '-f', target]);
  }
  console.log('Database initialization finished.');
}

// 仅作为独立 CLI 运行时解析模式并分发执行
if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const [mode, ...args] = process.argv.slice(2);
    if (mode === '--schema-only') initializeSchemaOnly({args});
    else if (mode === undefined) initializeDatabase();
    else throw new Error('Use init-db.mjs or init-db.mjs --schema-only --dotenv PATH.');
  } catch (error) { console.error(error.message); process.exitCode = 1; }
}
