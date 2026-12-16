// 本文件实现基于 Oracle Flashback SCN 与 Redis 的可验证未读汇总缓存（Verified Cache）。
// 核心设计：每次请求仍执行权威查询获取六项实时计数与权限判定，但借助 Flashback 版本栅栏验证若 5 秒内所有依赖表无任何提交变更，
// 则复用上一次采样时间 UPDATED_AT 以保持响应稳定；Redis 或 Flashback 故障时无感降级为直接返回本次权威查询结果。

import { createHash } from 'node:crypto';
import type { Connection } from 'oracledb';
import { getRedisClient } from '../../utils/redis';
import { unreadRedisCommand } from '../../utils/unread-redis';
import { v2One, type V2DbRecord } from '../../utils/v2';

// Include the base tables of both views as well as the tables named directly
// in the sampling query. A commit by any backend fences the old sample,
// including a delete or a single committed item from a failed batch.
const sources = ['n_users', 'n_user_settings', 'n_user_stats', 'n_notifications',
  'n_direct_conversations', 'n_direct_messages', 'n_direct_conversation_reads',
  'n_chat_channels', 'n_chat_messages', 'n_chat_channel_reads', 'n_groups',
  'n_group_members', 'n_group_invites', 'n_moderation_cases'];

// 构造跨全量依赖表的 Flashback 变更探针：只要任一表在给定 SCN 之后有已提交的增删改即令旧采样失效
const changes = sources.map(table => `SELECT 1 FROM ${table} VERSIONS BETWEEN SCN :scn AND MAXVALUE
  WHERE (VERSIONS_STARTSCN > :scn OR VERSIONS_ENDSCN > :scn) AND ROWNUM=1`).join(' UNION ALL ');
const timeFormat = `'YYYY-MM-DD"T"HH24:MI:SS.FF9'`;
// 综合验证采样时效（UTC 5 秒窗口内）、最早待过期邀请尚未跨过截止线、且所有基表自该 SCN 后无写入
const check = `SELECT 1 AS usable FROM dual WHERE
  SYS_EXTRACT_UTC(SYSTIMESTAMP) >= TO_TIMESTAMP(:sampled,${timeFormat})
  AND SYS_EXTRACT_UTC(SYSTIMESTAMP) < TO_TIMESTAMP(:sampled,${timeFormat}) + INTERVAL '5' SECOND
  AND (:expiry IS NULL OR CAST(SYSTIMESTAMP AS TIMESTAMP(9)) <= TO_TIMESTAMP(:expiry,${timeFormat}))
  AND NOT EXISTS (${changes})`;

// TEXT_VC can be truncated by Oracle. Only fingerprint complete definitions
// owned by the current schema. Synonyms, missing metadata and longer views
// use the authoritative read. Every hit also reads with current privileges.
const stateSQL = `SELECT DBMS_FLASHBACK.GET_SYSTEM_CHANGE_NUMBER AS scn,
  SYS_CONTEXT('USERENV','DB_UNIQUE_NAME') AS dbname, SYS_CONTEXT('USERENV','CON_ID') AS container,
  SYS_CONTEXT('USERENV','CURRENT_SCHEMA') AS owner,
  RAWTOHEX(STANDARD_HASH(p.text_vc,'SHA256')) AS profile_hash,
  RAWTOHEX(STANDARD_HASH(i.text_vc,'SHA256')) AS invite_hash
  FROM all_views p JOIN all_views i ON i.owner=p.owner
  WHERE p.owner=SYS_CONTEXT('USERENV','CURRENT_SCHEMA') AND p.view_name='V_USER_PROFILE_PUBLIC'
  AND i.view_name='V_GROUP_INVITE_DETAILS' AND p.text_length=LENGTHB(p.text_vc)
  AND i.text_length=LENGTHB(i.text_vc)`;

// 六项未读汇总指标对应的数据库列名
const counters = ['NOTIFICATIONS_UNREAD','DM_UNREAD','CHANNEL_UNREAD','MENTIONS_UNREAD',
  'GROUP_INVITES_PENDING','MODERATION_PENDING'];

// Redis 中序列化的缓存条目：记录采样前的数据库 SCN 与原始查询行
interface Entry { scn: number; row: V2DbRecord }

/**
 * 校验缓存条目结构合法性（SCN、六项非负整数计数、`UPDATED_AT` 与高精度 `SAMPLED` 一致），
 * 并调用数据库 Flashback 栅栏确认该采样至今仍有效。
 */
async function valid(db: Connection, entry: Entry): Promise<boolean> {
  const {row, scn} = entry;
  if (!Number.isSafeInteger(scn) || scn < 1 || typeof row?.SAMPLED !== 'string' ||
      !(row.EXPIRY === null || typeof row.EXPIRY === 'string')) return false;
  const counts = counters.map(field => row[field]);
  if (!counts.every(value => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) ||
      typeof row.UPDATED_AT !== 'string' || row.UPDATED_AT !== row.SAMPLED.slice(0,23) + 'Z') return false;
  return !!await v2One(db, check, {scn, sampled: row.SAMPLED, expiry: row.EXPIRY});
}

// Never overwrite a different observer's newer result. Redis expiry bounds
// storage only; eligibility is checked using the original database instant.
// Redis Lua CAS 脚本：仅在缓存值仍等于读取时的旧快照（或均为空）时覆写，并设置 5 秒存储上限
const replace = `local old = redis.call('GET',KEYS[1])
if (not old and ARGV[1]=='') or old==ARGV[1] then
  return redis.call('SET',KEYS[1],ARGV[2],'PX',5000)
end`;

/**
 * 结合数据库环境指纹与 Flashback 验证尝试复用缓存中的采样时间 `UPDATED_AT`。
 * 调用方传入权威查询回调 `fresh`，无论缓存是否命中或 Redis 是否异常，六项计数均以本次权威查询结果为准。
 */
export async function reuseVerifiedRow(db: Connection, viewer: number, admins: string,
  fresh: () => Promise<V2DbRecord | null>): Promise<V2DbRecord | null> {
  const redis = getRedisClient();
  // Redis 不可用时直接透传权威查询
  if (!redis || redis.status !== 'ready') return fresh();
  let key: string, scn: number, prior: string | null;
  try {
    // 采集库实例/容器/Schema、关键视图哈希与当前 SCN，隔离不同部署或视图热更后的缓存空间
    const state = await v2One(db, stateSQL);
    if (!state) return fresh();
    const identity = [state.DBNAME,state.CONTAINER,state.OWNER,state.PROFILE_HASH,state.INVITE_HASH];
    if (!identity.every(x => typeof x === 'string' && x.length > 0)) return fresh();
    scn = Number(state.SCN);
    if (!Number.isSafeInteger(scn) || scn < 1) return fresh();
    const domain = JSON.stringify([...identity,viewer,admins]);
    key = 'nuxt:unread:v1:' + createHash('sha256').update(domain).digest('hex');
    const result = await unreadRedisCommand(redis, 'get', [key]);
    if (result !== null && typeof result !== 'string') return fresh();
    prior = result;
  } catch { return fresh(); }
  // 始终执行本次请求的权威查询，以确认当前权限有效并取得实时计数
  const row = await fresh();
  if (!row) return null;
  try {
    if (prior) {
      const old: Entry = JSON.parse(prior);
      // 仅当六项计数与最早过期时间完全一致，且经 Flashback 证明旧 SCN 以来无变更时才复用旧时间戳
      if (old?.row && counters.every(field => row[field] === old.row[field]) &&
          row.EXPIRY === old.row.EXPIRY && await valid(db, old)) {
        // Retain only the verified sample time; all six counts and current
        // access came from this request's authoritative statement.
        return {...row, UPDATED_AT: old.row.UPDATED_AT};
      }
    }
    // 将本次 SCN 与权威行验证后以 CAS 方式写入 Redis，供后续 5 秒内未发生变更的请求复用
    const entry = {scn, row};
    if (await valid(db, entry))
      await unreadRedisCommand(redis, 'eval', [replace, '1', key, prior ?? '', JSON.stringify(entry)]);
  } catch { /* Redis, Flashback or malformed metadata cannot mask the fresh row. */ }
  return row;
}
