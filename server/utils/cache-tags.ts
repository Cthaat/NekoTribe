/**
 * Redis 响应缓存标签代际版本号管理工具。
 * 供 `api-cache.ts` 实现 O(1) 无扫描按标签失效：每个标签对应一个随机 UUID 代际号，
 * 写操作仅需轮转受影响标签的代际号，旧缓存键因包含旧版本号而自动失效并等待 TTL 回收。
 */
import { randomUUID } from 'node:crypto';
import type Redis from 'ioredis';

/** 标签版本号在 Redis 中的保留时长（7 天），需显著长于单条响应缓存的最大 TTL */
const tagTtlSeconds = 7 * 24 * 60 * 60;

/**
 * 批量读取指定缓存标签键的当前代际版本号；若某个标签缺失或已被 Redis 淘汰，
 * 则并发安全地使用 `SET ... NX` 签发全新 UUID，确保已过期标签下的旧响应不会被重新命中。
 */
export async function readCacheTagVersions(redis: Redis, keys: string[]): Promise<string[]> {
  if (keys.length === 0) return [];
  const values = await redis.mget(...keys);
  return Promise.all(keys.map(async (key, index) => {
    const current = values[index];
    if (current !== null && current !== undefined) return current;

    // A tag can be evicted while its cached payload is still present. Mint a
    // fresh generation so an older payload can never become current again.
    // 使用 NX 原子初始化，避免并发读请求各自生成不同版本号导致缓存抖动
    const generation = randomUUID();
    if (await redis.set(key, generation, 'EX', tagTtlSeconds, 'NX') === 'OK') return generation;
    // 若其他并发请求抢先写入成功，则回读胜出方的版本号；仍为 null 说明键在初始化瞬间异常消失
    const winner = await redis.get(key);
    if (winner === null) throw new Error('Cache tag disappeared during initialization');
    return winner;
  }));
}

/**
 * 批量轮转目标缓存标签的代际版本号，使所有依赖这些标签的已缓存响应即时逻辑失效。
 * 严格校验 pipeline 内每条 `SET` 均成功返回 `OK`，任一失败即抛错以便上层记录告警。
 */
export async function rotateCacheTags(redis: Redis, keys: string[]): Promise<void> {
  const generation = randomUUID();
  const pipeline = redis.pipeline();
  for (const key of keys) pipeline.set(key, generation, 'EX', tagTtlSeconds);
  const results = await pipeline.exec();
  // 校验整批管道执行结果无部分失败，防止只失效了部分关联标签造成脏读
  if (!results || results.length !== keys.length || results.some(([error, value]) => error || value !== 'OK')) {
    throw new Error('Cache tag rotation failed');
  }
}
