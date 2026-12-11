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

const changes = sources.map(table => `SELECT 1 FROM ${table} VERSIONS BETWEEN SCN :scn AND MAXVALUE
  WHERE (VERSIONS_STARTSCN > :scn OR VERSIONS_ENDSCN > :scn) AND ROWNUM=1`).join(' UNION ALL ');
const timeFormat = `'YYYY-MM-DD"T"HH24:MI:SS.FF9'`;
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

const counters = ['NOTIFICATIONS_UNREAD','DM_UNREAD','CHANNEL_UNREAD','MENTIONS_UNREAD',
  'GROUP_INVITES_PENDING','MODERATION_PENDING'];

interface Entry { scn: number; row: V2DbRecord }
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
  const row = await fresh();
  if (!row) return null;
  try {
    if (prior) {
      const old: Entry = JSON.parse(prior);
      if (old?.row && counters.every(field => row[field] === old.row[field]) &&
          row.EXPIRY === old.row.EXPIRY && await valid(db, old)) {
        // Retain only the verified sample time; all six counts and current
        // access came from this request's authoritative statement.
        return {...row, UPDATED_AT: old.row.UPDATED_AT};
      }
    }
    const entry = {scn, row};
    if (await valid(db, entry))
      await unreadRedisCommand(redis, 'eval', [replace, '1', key, prior ?? '', JSON.stringify(entry)]);
  } catch { /* Redis, Flashback or malformed metadata cannot mask the fresh row. */ }
  return row;
}
