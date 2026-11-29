import { defineNitroPlugin } from '#imports';
import { installUnreadDelivery } from '../services/v2/unread-hints';
import { unreadModerators } from '../services/v2/unread-policy';
import { sendWsNotificationToUser, WS_SERVER_ID } from '../utils/wsSession';
import { publishMessage, REDIS_CHANNELS, type WSMessage } from '../utils/redis';
import { v2Rows } from '../utils/v2';

async function user(id: number) {
  if (!Number.isSafeInteger(id) || id < 1) return;
  const frame: WSMessage = {type: 'unread_summary_invalidated', data: {server_id: WS_SERVER_ID}, timestamp: Date.now()};
  await Promise.allSettled([sendWsNotificationToUser(id, frame), publishMessage(REDIS_CHANNELS.USER_MESSAGE + id, frame)]);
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
    AND status='pending'`,
  moderation: `SELECT user_id FROM n_users u WHERE is_active=1 AND status='active' AND EXISTS (
    SELECT 1 FROM JSON_TABLE(:admins,'$[*]' COLUMNS(account VARCHAR2(512) PATH '$')) a
    WHERE a.account IN (LOWER(u.username),LOWER(u.email)))`
};

export default defineNitroPlugin(() => {
  installUnreadDelivery({user, async audience(db, scope, id) {
    const rows = scope === 'moderation'
      ? await v2Rows(db, queries.moderation, {admins: await unreadModerators()})
      : await v2Rows(db, queries[scope], {id: id!});
    for (let start = 0; start < rows.length; start += 16)
      await Promise.all(rows.slice(start, start + 16).map(row => user(Number(row.USER_ID))));
  }});
});
