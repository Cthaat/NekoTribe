import { defineNitroPlugin } from '#imports';
import { installUnreadDelivery } from '../services/v2/unread-hints';
import { unreadModerators } from '../services/v2/unread-policy';
import { sendWsNotificationToUser, WS_SERVER_ID } from '../utils/wsSession';
import { getRedisPublisher, REDIS_CHANNELS, type WSMessage } from '../utils/redis';
import { unreadRedisCommand } from '../utils/unread-redis';
import { getOracleConnection } from '../utils/oracle';
import { v2Rows } from '../utils/v2';

async function user(id: number) {
  if (!Number.isSafeInteger(id) || id < 1) return;
  const frame: WSMessage = {type: 'unread_summary_invalidated', data: {server_id: WS_SERVER_ID}, timestamp: Date.now()};
  const publisher = getRedisPublisher();
  await Promise.allSettled([sendWsNotificationToUser(id, frame), publisher?.status === 'ready' &&
    unreadRedisCommand(publisher, 'publish', [REDIS_CHANNELS.USER_MESSAGE + id, JSON.stringify(frame)])]);
}

const members = `SELECT gm.user_id FROM n_chat_channels c JOIN n_group_members gm ON gm.group_id=c.group_id
  JOIN n_groups g ON g.group_id=gm.group_id WHERE c.channel_id=:id AND gm.status IN ('active','muted')
  AND g.is_active=1 AND g.is_deleted=0`;
const queries = {
  channel: members + " AND (c.is_private=0 OR gm.role IN ('owner','admin','moderator'))",
  // A visibility transition affects the union of the public and private audiences.
  channelTransition: members,
  group: `SELECT user_id FROM n_group_members WHERE group_id=:id AND status IN ('active','muted')
    UNION SELECT invitee_id AS user_id FROM n_group_invites WHERE group_id=:id AND invitee_id IS NOT NULL
    AND status='pending' AND (max_uses IS NULL OR NVL(used_count,0)<max_uses)
    AND (expires_at IS NULL OR expires_at>=CAST(SYSTIMESTAMP AS TIMESTAMP(9)))`,
  moderation: `SELECT user_id FROM n_users u WHERE is_active=1 AND status='active' AND EXISTS (
    SELECT 1 FROM JSON_TABLE(:admins,'$[*]' COLUMNS(account VARCHAR2(512) PATH '$')) a
    WHERE a.account IN (LOWER(u.username),LOWER(u.email)))`
};

async function recipients(scope: keyof typeof queries, id: number | undefined, after: number) {
  const sql = `SELECT user_id FROM (${queries[scope]}) WHERE user_id>:after ORDER BY user_id FETCH FIRST 32 ROWS ONLY`;
  const binds: Record<string, string | number> = {after};
  if (scope === 'moderation') binds.admins = await unreadModerators();
  else if (id !== undefined) binds.id = id;
  else return [];
  const db = await getOracleConnection();
  try {
    const rows = await v2Rows(db, sql, binds);
    return rows.map(row => Number(row.USER_ID));
  } finally { await db.close(); }
}

export default defineNitroPlugin(() => {
  installUnreadDelivery(async hint => {
    if (hint.scope === 'user') return user(hint.id);
    let after = 0;
    const end = Date.now() + 5000;
    while (Date.now() < end) {
      const ids = await recipients(hint.scope, hint.id, after);
      // Release the page connection before revalidating individual devices.
      for (const id of ids) {
        if (!Number.isSafeInteger(id) || id <= after || Date.now() >= end) return;
        await user(id);
        after = id;
      }
      if (ids.length < 32) return;
    }
  });
});
