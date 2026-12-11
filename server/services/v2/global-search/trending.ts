import { randomUUID } from 'node:crypto';
import type { Connection } from 'oracledb';
import type Redis from 'ioredis';
import { binary, displayTerm, fold, isKind, kinds, validId } from './protocol';
import type { Kind, SearchKey } from './protocol';
import { visibleSources } from './sources';
import { getRedisClient } from '../../../utils/redis';
import { v2Throw } from '../../../utils/v2';
import { logWarn } from '../../../utils/logging';

const zset = 'neko:v2:search:trending:1';
const day = 86400000;
const week = 7 * day;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

async function redisNow(client: Redis) {
  const [seconds, microseconds] = await client.time();
  return Number(seconds) * 1000 + Math.floor(Number(microseconds) / 1000);
}

export async function writeTrend(term: string, source: SearchKey) {
  try {
    const client = getRedisClient();
    if (!client) throw new Error();
    const score = await redisNow(client);
    const member = JSON.stringify([randomUUID(), term, source[0], source[2]]);
    await client.zadd(zset, 'NX', score, member);
    await client.zremrangebyscore(zset, '-inf', score - week);
  } catch { logWarn('search:trend:write-unavailable', {}); }
}

function parseMember(member: string): [Kind, string, string] | undefined {
  try {
    const value: unknown = JSON.parse(member);
    if (!Array.isArray(value) || value.length !== 4) return;
    const [event, term, kind, id] = value;
    if (typeof event === 'string' && uuid.test(event) && typeof term === 'string' &&
        fold(displayTerm(term)) === term && isKind(kind) && validId(kind, id)) return [kind, id, term];
  } catch { /* Ignore invalid members from other writers. */ }
}

export async function readTrends(connection: Connection, viewer: number | null, window: '24h' | '7d', limit: number) {
  let members: string[];
  try {
    const client = getRedisClient();
    if (!client) throw new Error();
    const now = await redisNow(client);
    members = await client.zrangebyscore(zset, '(' + (now - (window === '24h' ? day : week)), now);
  } catch { return v2Throw(503, '热搜暂不可用', 50301); }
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
    for (let i = 0; i < ids.length; i += 200) {
      for await (const source of visibleSources(connection, viewer, kind, { ids: ids.slice(i, i + 200) })) {
        if (!source.anonymous) continue;
        const labels = source.labels.map(fold);
        for (const [term, count] of group.get(source.id) ?? []) {
          if (labels.some(label => label.includes(term))) counts.set(term, (counts.get(term) ?? 0) + count);
        }
      }
    }
  }
  return [...counts].map(([term, count]) => ({ term, count }))
    .sort((a, b) => b.count - a.count || binary(a.term, b.term)).slice(0, limit);
}
