// Oracle 数据库连接池单例管理模块：
// 负责基于 Nuxt runtimeConfig 惰性创建并复用全局连接池、暴露监控指标、
// 在签出连接时重置历史查询缓存来源（避免复用连接跨请求泄漏上下文）及优雅关闭连接池。
import {
  useRuntimeConfig
} from '#imports';
import oracledb from 'oracledb';
import {
  logError,
  logInfo
} from '~/server/utils/logging';
import { clearOracleQueryCacheSource } from '~/server/utils/oracle-query-cache';

// 进程级共享 Oracle 连接池实例，未初始化或已关闭时为 null
let pool: oracledb.Pool | null = null;

/**
 * 返回当前连接池的已打开连接数与正在使用连接数快照，供可观测性指标采集。
 */
export function oraclePoolMetrics() {
  return { open: pool?.connectionsOpen ?? 0, inUse: pool?.connectionsInUse ?? 0 };
}

/**
 * 惰性初始化并返回全局 Oracle 连接池；若已创建则直接复用现有实例。
 * 初始化失败时仅输出白名单格式的驱动错误码（ORA/NJS/DPI），避免日志泄露敏感配置。
 */
export async function initOraclePool(): Promise<oracledb.Pool> {
  if (pool) return pool;

  const runtimeConfig = useRuntimeConfig();
  const poolMin = Number(runtimeConfig.oraclePoolMin) || 2;
  const poolMax = Number(runtimeConfig.oraclePoolMax) || 10;
  const poolIncrement =
    Number(runtimeConfig.oraclePoolIncrement) || 1;

  logInfo('oracle', {
    event: 'pool:create:start',
    host: runtimeConfig.oracleHost,
    port: runtimeConfig.oraclePort,
    serviceName: runtimeConfig.oracleServiceName,
    poolMin,
    poolMax,
    poolIncrement
  });

  try {
    // 配置空闲回收（300s）与排队上限（100 / 60s），控制高并发下的排队内存与等待时长
    pool = await oracledb.createPool({
      user: runtimeConfig.oracleUser,
      password: runtimeConfig.oraclePassword,
      connectString: `${runtimeConfig.oracleHost}:${runtimeConfig.oraclePort}/${runtimeConfig.oracleServiceName}`,
      poolMin,
      poolMax,
      poolIncrement,
      poolTimeout: 300,
      queueMax: 100,
      queueTimeout: 60000
    });
    logInfo('oracle', {
      event: 'pool:create:success'
    });
    return pool;
  } catch (error) {
    // 仅提取符合 Oracle/node-oracledb/ODPI-C 规范的错误码，防止原始异常串暴露密码或主机细节
    let code: unknown;
    try { code = (error as { code?: unknown } | null)?.code; }
    catch { code = undefined; }
    logError('oracle', {
      event: 'pool:create:error',
      category: 'oracle_pool_initialization_failed',
      code: typeof code === 'string' && /^(?:ORA-\d{5}|NJS-\d{3,5}|DPI-\d{4})$/.test(code)
        ? code
        : 'unknown'
    });
    throw error;
  }
}

/**
 * 从全局连接池签出一条连接，并清除其上一次请求挂载的查询缓存上下文，确保直连调用默认不命中旧缓存源。
 */
export async function getOracleConnection(): Promise<oracledb.Connection> {
  const activePool = await initOraclePool();
  return clearOracleQueryCacheSource(
    await activePool.getConnection()
  );
}

/**
 * 优雅关闭全局连接池并重置单例引用，常用于服务端停机钩子。
 */
export async function closeOraclePool(): Promise<void> {
  if (!pool) return;

  logInfo('oracle', {
    event: 'pool:close:start'
  });
  await pool.close();
  logInfo('oracle', {
    event: 'pool:close:success'
  });
  pool = null;
}
