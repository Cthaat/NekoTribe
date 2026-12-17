// GET /api/ready 服务就绪探针接口（Readiness Probe）：
// 并发检测 Oracle 数据库与 Redis 连通性，通过进程内单飞合并（single-flight）与 2s 超时保护防止探针风暴，
// 强制禁用缓存；全部就绪返回 200 `{ status: 'ready' }`，任一依赖异常或超时返回 503 `{ status: 'unavailable' }`。

import { getOracleConnection } from '../utils/oracle';
import { getRedisClient } from '../utils/redis';

/** 单次就绪探测最大等待时长（毫秒），超时即视为未就绪。 */
const PROBE_TIMEOUT_MS = 2000;
/** 当前进行中的共享探测 Promise，用于在高频探针并发到达时复用结果、避免压垮后端依赖。 */
let activeProbe: Promise<boolean> | undefined;

/** 探测 Oracle 数据库连通性：获取连接执行 `ping`，并在 `finally` 中确保归还/关闭连接。 */
async function checkOracle(): Promise<boolean> {
  const connection = await getOracleConnection();
  try {
    await connection.ping();
    return true;
  } finally {
    await connection.close();
  }
}

/** 探测 Redis 客户端连通性：要求客户端处于 `ready` 状态且 `PING` 返回 `PONG`。 */
async function checkRedis(): Promise<boolean> {
  const redis = getRedisClient();
  return redis?.status === 'ready' && await redis.ping() === 'PONG';
}

/**
 * 在截止时间内并发探测所有核心依赖；
 * 若已有进行中的探测任务则直接复用其 Promise，完成后统一清理定时器与共享引用。
 */
function readyWithinDeadline(): Promise<boolean> {
  // 单飞复用：并发到达的就绪探针共享同一轮后端检测结果
  if (activeProbe) return activeProbe;

  let timer: ReturnType<typeof setTimeout> | undefined;
  // 构造超时兜底分支，确保依赖卡死时能在 PROBE_TIMEOUT_MS 内快速返回未就绪
  const deadline = new Promise<boolean>(resolve => {
    timer = setTimeout(() => resolve(false), PROBE_TIMEOUT_MS);
  });
  // 使用 allSettled 并发等待全部检查，任一拒绝或返回 false 均判定整体未就绪
  const checks = Promise.allSettled([checkOracle(), checkRedis()])
    .then(results => results.every(result => result.status === 'fulfilled' && result.value))
    .finally(() => {
      // 探测结束后及时清理计时器并释放共享句柄，允许下一轮重新探测
      clearTimeout(timer);
      activeProbe = undefined;
    });
  activeProbe = Promise.race([checks, deadline]);
  return activeProbe;
}

/** 处理就绪探针请求：禁止缓存，未就绪时显式设置 HTTP 503 状态码。 */
export default defineEventHandler(async event => {
  setResponseHeader(event, 'Cache-Control', 'no-store');
  const ready = await readyWithinDeadline();
  if (!ready) setResponseStatus(event, 503);
  return { status: ready ? 'ready' : 'unavailable' };
});
