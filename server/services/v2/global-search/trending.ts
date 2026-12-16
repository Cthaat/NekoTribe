// 全局搜索热搜榜读写服务（基于 Redis ZSET 存储近 7 天搜索事件 + Oracle 实时可见性复核）。
// 核心不变量：每条热搜埋点均绑定其命中过的公开资源 `(kind, id)`；读取榜单时按当前查看者权限回表校验，
// 仅当关联资源仍匿名公开可见且当前文案仍包含该搜索词时才计入热度，彻底杜绝已删/转私密/被屏蔽内容泄露。

import { randomUUID } from 'node:crypto';
import type { Connection } from 'oracledb';
import type Redis from 'ioredis';
import { binary, displayTerm, fold, isKind, kinds, validId } from './protocol';
import type { Kind, SearchKey } from './protocol';
import { visibleSources } from './sources';
import { getRedisClient } from '../../../utils/redis';
import { v2Throw } from '../../../utils/v2';
import { logWarn } from '../../../utils/logging';

/** Redis 热搜事件有序集合键名与 24 小时 / 7 天滑动窗口毫秒数。 */
const zset = 'neko:v2:search:trending:1';
const day = 86400000;
const week = 7 * day;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

/** 以 Redis 服务端 `TIME` 为统一时钟基准（毫秒），消除多应用实例间的本机时钟漂移。 */
async function redisNow(client: Redis) {
  const [seconds, microseconds] = await client.time();
  return Number(seconds) * 1000 + Math.floor(Number(microseconds) / 1000);
}

/**
 * 写入单次搜索热搜事件（以随机 UUID 区分独立搜索事件，score 为 Redis 毫秒时间戳）并裁剪 7 天前旧记录。
 * 写入失败仅记录告警日志而不中断主搜索响应。
 */
export async function writeTrend(term: string, source: SearchKey) {
  try {
    const client = getRedisClient();
    if (!client) throw new Error();
    const score = await redisNow(client);
    const member = JSON.stringify([randomUUID(), term, source[0], source[2]]);
    await client.zadd(zset, 'NX', score, member);
    // 顺带滚动清理超过 7 天最大统计窗口的过期事件
    await client.zremrangebyscore(zset, '-inf', score - week);
  } catch { logWarn('search:trend:write-unavailable', {}); }
}

/**
 * 解析并校验 Redis ZSET 成员 JSON 四元组 `[uuid, term, kind, id]`；
 * 任何格式错误、非规范折叠词或非法资源 ID 均安全忽略。
 */
function parseMember(member: string): [Kind, string, string] | undefined {
  try {
    const value: unknown = JSON.parse(member);
    if (!Array.isArray(value) || value.length !== 4) return;
    const [event, term, kind, id] = value;
    if (typeof event === 'string' && uuid.test(event) && typeof term === 'string' &&
        fold(displayTerm(term)) === term && isKind(kind) && validId(kind, id)) return [kind, id, term];
  } catch { /* Ignore invalid members from other writers. */ }
}

/**
 * 统计指定时间窗口（`24h` 或 `7d`）内的热搜词榜单：
 * 1. 从 Redis ZSET 拉取左开右闭区间 `(now - window, now]` 内的全部搜索事件（Redis 不可用返回 50301）；
 * 2. 按 `kind -> id -> term` 聚合候选计数；
 * 3. 每批 200 个 ID 回查 Oracle `visibleSources`，过滤掉已删除、不再公开、被查看者拉黑/屏蔽或已改写不再包含该词的资源；
 * 4. 按热度降序、同热度按词条 UTF-8 字节序升序截断至 `limit` 条。
 */
export async function readTrends(connection: Connection, viewer: number | null, window: '24h' | '7d', limit: number) {
  let members: string[];
  try {
    const client = getRedisClient();
    if (!client) throw new Error();
    const now = await redisNow(client);
    members = await client.zrangebyscore(zset, '(' + (now - (window === '24h' ? day : week)), now);
  } catch { return v2Throw(503, '热搜暂不可用', 50301); }
  // 建立三级索引 kind -> resourceId -> term -> eventCount，便于后续按资源批量回表校验
  const sources = new Map<Kind, Map<string, Map<string, number>>>();
  for (const member of members) {
    const parts = parseMember(member);
    if (!parts) continue;
    const [kind, id, term] = parts;
    let ids = sources.get(kind);
    if (!ids) sources.set(kind, ids = new Map());
    let terms = ids.get(id);
    if (!terms) ids.set(id, terms = new Map());
    terms.set(term, (terms.get(term) ?? 0) + 1);
  }

  const counts = new Map<string, number>();
  for (const kind of kinds) {
    const group = sources.get(kind);
    if (!group) continue;
    const ids = [...group.keys()];
    // 分批 200 个 ID 回查 Oracle（避免 IN 列表过大），核验资源仍对当前查看者可见且保持匿名公开
    for (let i = 0; i < ids.length; i += 200) {
      for await (const source of visibleSources(connection, viewer, kind, { ids: ids.slice(i, i + 200) })) {
        if (!source.anonymous) continue;
        const labels = source.labels.map(fold);
        for (const [term, count] of group.get(source.id) ?? []) {
          // 二次确认当前文案仍包含该搜索词，避免资源被编辑后仍凭旧词条上榜
          if (labels.some(label => label.includes(term))) counts.set(term, (counts.get(term) ?? 0) + count);
        }
      }
    }
  }
  return [...counts].map(([term, count]) => ({ term, count }))
    .sort((a, b) => b.count - a.count || binary(a.term, b.term)).slice(0, limit);
}
