import { createHash } from 'node:crypto';
import type { Connection } from 'oracledb';
import { getRedisClient } from '../../utils/redis';
import { v2One, type V2DbRecord } from '../../utils/v2';

// Include the base tables of both views as well as the tables named directly
// in the sampling query. A commit by any backend fences the old sample,
// including a delete or a single committed item from a failed batch.
const sources = ['n_users', 'n_user_settings', 'n_user_stats', 'n_notifications',
  'n_direct_conversations', 'n_direct_messages', 'n_direct_conversation_reads',
  'n_chat_channels', 'n_chat_messages', 'n_chat_channel_reads', 'n_groups',
  'n_group_members', 'n_group_invites', 'n_moderation_cases'];

const changes = sources.map(table => `SELECT 1 FROM ${table} VERSIONS BETWEEN SCN :scn AND MAXVALUE
  WHERE (VERSIONS_STARTSCN > :scn OR VERSIONS_ENDSCN > :scn) AND ROWNUM=1`).join(' UNION ALL ');
const timeFormat = `'YYYY-MM-DD"T"HH24:MI:SS.FF9'`;
const check = `SELECT 1 AS usable FROM dual WHERE
  SYS_EXTRACT_UTC(SYSTIMESTAMP) >= TO_TIMESTAMP(:sampled,${timeFormat})
  AND SYS_EXTRACT_UTC(SYSTIMESTAMP) < TO_TIMESTAMP(:sampled,${timeFormat}) + INTERVAL '5' SECOND
  AND (:expiry IS NULL OR CAST(SYSTIMESTAMP AS TIMESTAMP(9)) <= TO_TIMESTAMP(:expiry,${timeFormat}))
  AND NOT EXISTS (${changes})`;

interface Entry { scn: number; row: V2DbRecord }
async function valid(db: Connection, entry: Entry): Promise<boolean> {
  const {row, scn} = entry;
  if (!Number.isSafeInteger(scn) || scn < 1 || typeof row?.SAMPLED !== 'string' ||
      !(row.EXPIRY === null || typeof row.EXPIRY === 'string')) return false;
  const counts = [row.NOTIFICATIONS_UNREAD,row.DM_UNREAD,row.CHANNEL_UNREAD,
    row.MENTIONS_UNREAD,row.GROUP_INVITES_PENDING,row.MODERATION_PENDING];
  if (!counts.every(value => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) ||
      typeof row.UPDATED_AT !== 'string' || row.UPDATED_AT !== row.SAMPLED.slice(0,23) + 'Z') return false;
  return !!await v2One(db, check, {scn, sampled: row.SAMPLED, expiry: row.EXPIRY});
}

// Never overwrite a different observer's newer result. Redis expiry bounds
// storage only; eligibility is checked using the original database instant.
const replace = `local old = redis.call('GET',KEYS[1])
if (not old and ARGV[1]=='') or old==ARGV[1] then
  return redis.call('SET',KEYS[1],ARGV[2],'PX',5000)
end`;

export async function reuseVerifiedRow(db: Connection, viewer: number, admins: string,
  fresh: () => Promise<V2DbRecord | null>): Promise<V2DbRecord | null> {
  const redis = getRedisClient();
  if (!redis || redis.status !== 'ready') return fresh();
  let key: string, scn: number, prior: string | null;
  try {
    const state = await v2One(db, `SELECT DBMS_FLASHBACK.GET_SYSTEM_CHANGE_NUMBER AS scn,
      SYS_CONTEXT('USERENV','DB_UNIQUE_NAME') AS dbname, SYS_CONTEXT('USERENV','CON_ID') AS container,
      SYS_CONTEXT('USERENV','CURRENT_SCHEMA') AS owner FROM dual`);
    if (!state || ![state.DBNAME,state.CONTAINER,state.OWNER].every(x => typeof x==='string' && x.length)) return fresh();
    scn = Number(state.SCN);
    if (!Number.isSafeInteger(scn) || scn < 1) return fresh();
    const domain = JSON.stringify([state.DBNAME,state.CONTAINER,state.OWNER,viewer,admins]);
    key = 'nuxt:unread:v1:' + createHash('sha256').update(domain).digest('hex');
    prior = await redis.get(key);
    if (prior) {
      const entry: Entry = JSON.parse(prior);
      if (await valid(db, entry)) return entry.row;
    }
  } catch { return fresh(); }
  const row = await fresh();
  if (row) {
    const entry = {scn, row};
    try {
      if (await valid(db, entry)) await redis.eval(replace, 1, key, prior ?? '', JSON.stringify(entry));
    } catch { /* The complete Oracle sample remains authoritative. */ }
  }
  return row;
}
