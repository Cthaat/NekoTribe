/**
 * 用户临时封禁到期自动恢复服务模块。
 * 同时支撑登录/认证路径的实时按需解封（阻塞等锁确保立即生效）与后台定时任务的批量清扫
 * （使用 `SKIP LOCKED` 与单轮 25 秒预算避免多实例锁竞争和长时间占连接）。
 */
import type { Connection } from 'oracledb';
import contract from '../../../specifications/requirements/moderation-ban-expiry.json';
import { v2Execute, v2Number, v2One, v2Rows, v2ServerError } from '~/server/utils/v2';

/** 后台定时扫描到期封禁的执行间隔（毫秒，来自契约配置）。 */
export const banExpiryIntervalMs = contract.intervalSeconds * 1000;

/**
 * 在独立事务中检查并恢复指定用户的到期封禁。
 * 锁定账号行后，仅当账号成功恢复（更新 1 行）时同步将对应的封禁记录置为已过期，确保账号状态与封禁表原子一致。
 */
export async function restoreExpiredBan(connection: Connection, userId: number, skipLocked = false): Promise<void> {
  const key = { user_id: userId };
  const { lock, restore, expire } = contract.sql;
  // 后台清扫开启 SKIP LOCKED 以跳过正在被登录或人工审核锁定的账号行，防止队列阻塞。
  const lockStatement = skipLocked ? lock + ' SKIP LOCKED' : lock;
  try {
    if (await v2One(connection, lockStatement, key) && await v2Execute(connection, restore, key, false) === 1) {
      if (await v2Execute(connection, expire, key, false) < 1) v2ServerError();
    }
    await connection.commit();
  } catch (error) {
    try { await connection.rollback(); } catch { v2ServerError(); }
    throw error;
  }
}

/**
 * 后台定时任务入口：批量拉取封禁已到期的候选用户并逐个尝试非阻塞解封。
 * 单轮设置 25 秒墙钟预算，超时即中止留待下一轮继续处理，避免连接池饥饿。
 */
export async function sweepExpiredBans(connection: Connection): Promise<void> {
  const deadline = performance.now() + 25_000;
  const rows = await v2Rows(connection, contract.sql.candidates);
  for (const row of rows) {
    if (performance.now() >= deadline) break;
    await restoreExpiredBan(connection, v2Number(row.USER_ID), true);
  }
}
