import type { Connection } from 'oracledb';
import { singleBackendCacheEnabled } from '../../utils/cache-mode';
import { v2One } from '../../utils/v2';
import { unreadModerators } from './unread-policy';

// One Oracle statement gives authorization and all counters one read-consistent
// SCN. Keep the database timestamp at native precision through the expiry check.
const sql = `WITH sample AS (SELECT SYSTIMESTAMP AS at_time FROM dual),
  invites AS (SELECT COUNT(*) AS group_invites_pending, MIN(v.expires_at) AS first_expiry
    FROM v_group_invite_details v JOIN n_groups g ON g.group_id=v.group_id CROSS JOIN sample
    WHERE v.invitee_id=:viewer AND v.status='pending' AND g.is_active=1 AND g.is_deleted=0
      AND (v.max_uses IS NULL OR NVL(v.used_count,0)<v.max_uses)
      AND (v.expires_at IS NULL OR v.expires_at>=CAST(sample.at_time AS TIMESTAMP(9)))),
  inbox AS (SELECT COUNT(*) AS notifications_unread, COUNT(CASE WHEN type='mention' THEN 1 END) AS mentions_unread
    FROM n_notifications WHERE user_id=:viewer AND is_read=0 AND deleted_at IS NULL)
SELECT inbox.notifications_unread, inbox.mentions_unread,
  (SELECT COUNT(*) FROM n_direct_conversations c
    JOIN v_user_profile_public peer ON peer.user_id=CASE WHEN c.user_low_id=:viewer THEN c.user_high_id ELSE c.user_low_id END
    JOIN n_direct_messages dm ON dm.conversation_id=c.conversation_id
    LEFT JOIN n_direct_conversation_reads r ON r.conversation_id=c.conversation_id AND r.user_id=:viewer
    WHERE :viewer IN (c.user_low_id,c.user_high_id) AND c.is_deleted=0 AND dm.is_deleted=0
      AND dm.sender_id<>:viewer AND dm.message_id>NVL(r.last_read_message_id,0)) AS dm_unread,
  (SELECT COUNT(*) FROM n_group_members gm JOIN n_groups g ON g.group_id=gm.group_id
    JOIN n_chat_channels c ON c.group_id=g.group_id JOIN n_chat_messages m ON m.channel_id=c.channel_id
    LEFT JOIN n_chat_channel_reads r ON r.channel_id=c.channel_id AND r.user_id=:viewer
    WHERE gm.user_id=:viewer AND gm.status IN ('active','muted') AND g.is_active=1 AND g.is_deleted=0
      AND c.is_deleted=0 AND (c.is_private=0 OR gm.role IN ('owner','admin','moderator'))
      AND m.is_deleted=0 AND m.message_id>NVL(r.last_read_message_id,0)) AS channel_unread,
  invites.group_invites_pending,
  TO_CHAR(invites.first_expiry,'YYYY-MM-DD"T"HH24:MI:SS.FF9') AS expiry,
  TO_CHAR(SYS_EXTRACT_UTC(sample.at_time),'YYYY-MM-DD"T"HH24:MI:SS.FF9') AS sampled,
  CASE WHEN EXISTS (SELECT 1 FROM JSON_TABLE(:admins,'$[*]' COLUMNS (account VARCHAR2(512) PATH '$')) a
    WHERE a.account IN (LOWER(u.username),LOWER(u.email)))
    THEN (SELECT COUNT(*) FROM n_moderation_cases WHERE status='pending') ELSE 0 END AS moderation_pending,
  TO_CHAR(SYS_EXTRACT_UTC(sample.at_time),'YYYY-MM-DD"T"HH24:MI:SS.FF3"Z"') AS updated_at
FROM n_users u CROSS JOIN sample CROSS JOIN inbox CROSS JOIN invites
WHERE u.user_id=:viewer AND u.is_active=1 AND u.status='active'`;

function count(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw Error('Invalid unread count');
  return value;
}

// Process totals only. Never label a series with an account, key or policy.
const stages = { bypass: 0, lookup: 0, hit: 0, aggregate: 0 };
export const unreadSummaryStages = () => ({ ...stages });

export async function sampleUnreadSummary(db: Connection, viewer: number) {
  const admins = await unreadModerators();
  const cache = singleBackendCacheEnabled && process.env.NEKO_UNREAD_VERIFIED_CACHE === '1';
  stages[cache ? 'lookup' : 'bypass']++;
  const fresh = () => {
    stages.aggregate++;
    return v2One(db, sql, {viewer, admins});
  };
  const row = cache
    ? await (await import('./unread-cache')).reuseVerifiedRow(db, viewer, admins, fresh, () => stages.hit++)
    : await fresh();
  if (!row) return null;
  if (typeof row.UPDATED_AT !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(row.UPDATED_AT))
    throw Error('Invalid unread timestamp');
  return {
    notifications_unread: count(row.NOTIFICATIONS_UNREAD), dm_unread: count(row.DM_UNREAD),
    channel_unread: count(row.CHANNEL_UNREAD), mentions_unread: count(row.MENTIONS_UNREAD),
    group_invites_pending: count(row.GROUP_INVITES_PENDING), moderation_pending: count(row.MODERATION_PENDING),
    updated_at: row.UPDATED_AT
  };
}
