// 本文件实现用户全维度未读汇总快照采样（系统通知、私信、群频道消息、@提及、待处理群邀请及平台待审工单）。
// 核心设计：通过单条 Oracle SQL 在同一 SCN 快照下完成账号状态核验与六项聚合统计，
// 并按需接入 unread-cache.ts 复用经 Flashback 验证的采样时间戳。

import type { Connection } from 'oracledb';
import { v2One } from '../../utils/v2';
import { unreadModerators } from './unread-policy';

// One Oracle statement gives authorization and all counters one read-consistent
// SCN. Keep the database timestamp at native precision through the expiry check.
// 单语句汇总 SQL 说明：
// - sample CTE 固定本次查询的数据库基准时间戳，供群邀请过期判断、采样时间输出与缓存校验共用；
// - invites/inbox 分别统计有效待处理群邀请（及最早过期时刻）与未读通知/提及数；
// - dm_unread / channel_unread 依据各自已读水位表仅计入可见且未删除的新增消息；
// - moderation_pending 仅当用户命中实时审核员白名单时统计 pending 工单，否则恒为 0；
// - 末尾 WHERE 限定仅活跃账号返回行，账号停用时返回 null。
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

/** 校验单一项未读计数值为非负安全整数，防止异常数据库返回值污染响应。 */
function count(value: unknown): number {
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 0) throw Error('Invalid unread count');
  return value;
}

/**
 * 为指定活跃用户采样六项未读计数与采样时间戳；账号不可用时返回 `null`。
 * 开启 `NEKO_UNREAD_VERIFIED_CACHE=1` 时经由 `unread-cache.ts` 在无库变更前提下稳定 `updated_at`。
 */
export async function sampleUnreadSummary(db: Connection, viewer: number) {
  const admins = await unreadModerators();
  const fresh = () => v2One(db, sql, {viewer, admins});
  // 按特性开关决定是否启用基于 SCN 的可验证缓存复用层
  const row = process.env.NEKO_UNREAD_VERIFIED_CACHE === '1'
    ? await (await import('./unread-cache')).reuseVerifiedRow(db, viewer, admins, fresh)
    : await fresh();
  if (!row) return null;
  // 严格校验时间戳格式为 UTC 毫秒级 ISO-8601
  if (typeof row.UPDATED_AT !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(row.UPDATED_AT))
    throw Error('Invalid unread timestamp');
  return {
    notifications_unread: count(row.NOTIFICATIONS_UNREAD), dm_unread: count(row.DM_UNREAD),
    channel_unread: count(row.CHANNEL_UNREAD), mentions_unread: count(row.MENTIONS_UNREAD),
    group_invites_pending: count(row.GROUP_INVITES_PENDING), moderation_pending: count(row.MODERATION_PENDING),
    updated_at: row.UPDATED_AT
  };
}
