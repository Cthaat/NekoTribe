// 未读汇总失效提示（`unread_summary_invalidated`）实时推送 Nitro 插件。
// 职责：向 `unread-hints.ts` 安装异步投递回调，将业务写接口提交后入队的单用户或群体作用域提示
// 展开为具体在线用户集合，并通过本机 WebSocket 会话与 Redis Pub/Sub 通道进行多实例扇出广播。
// 关键不变量：群体扇出按 32 人/页分批查询并即刻释放数据库连接，同时受 5 秒单次预算限制以防慢扩散阻塞队列。
import { defineNitroPlugin } from '#imports';
import { installUnreadDelivery } from '../services/v2/unread-hints';
import { unreadModerators } from '../services/v2/unread-policy';
import { sendWsNotificationToUser, WS_SERVER_ID } from '../utils/wsSession';
import { getRedisPublisher, REDIS_CHANNELS, type WSMessage } from '../utils/redis';
import { unreadRedisCommand } from '../utils/unread-redis';
import { getOracleConnection } from '../utils/oracle';
import { v2Rows } from '../utils/v2';

/**
 * 向单个目标用户投递未读汇总失效帧：
 * 并行通知本机已连接的 WebSocket 会话，并在 Redis 发布连接就绪时写入用户专属 Pub/Sub 频道以触达其余实例。
 */
async function user(id: number) {
  if (!Number.isSafeInteger(id) || id < 1) return;
  const frame: WSMessage = {type: 'unread_summary_invalidated', data: {server_id: WS_SERVER_ID}, timestamp: Date.now()};
  const publisher = getRedisPublisher();
  // 使用 allSettled 隔离本机 WS 与跨实例 Redis 发布，单通道失败不影响另一通道投递
  await Promise.allSettled([sendWsNotificationToUser(id, frame), publisher?.status === 'ready' &&
    unreadRedisCommand(publisher, 'publish', [REDIS_CHANNELS.USER_MESSAGE + id, JSON.stringify(frame)])]);
}

// 活跃未删群组中所有活跃/禁言成员的公共基础子查询
const members = `SELECT gm.user_id FROM n_chat_channels c JOIN n_group_members gm ON gm.group_id=c.group_id
  JOIN n_groups g ON g.group_id=gm.group_id WHERE c.channel_id=:id AND gm.status IN ('active','muted')
  AND g.is_active=1 AND g.is_deleted=0`;
// 按广播作用域定义受众用户 ID 查询模板（与 unread-summary.ts 统计口径保持一致）
const queries = {
  // 普通频道消息仅通知对该频道可见的成员（公开频道全体成员，私密频道仅群主/管理员/版主）
  channel: members + " AND (c.is_private=0 OR gm.role IN ('owner','admin','moderator'))",
  // A visibility transition affects the union of the public and private audiences.
  channelTransition: members,
  // 群组变更同时覆盖群内成员及持有未过期、未达上限待处理群邀请的被邀请人
  group: `SELECT user_id FROM n_group_members WHERE group_id=:id AND status IN ('active','muted')
    UNION SELECT invitee_id AS user_id FROM n_group_invites WHERE group_id=:id AND invitee_id IS NOT NULL
    AND status='pending' AND (max_uses IS NULL OR NVL(used_count,0)<max_uses)
    AND (expires_at IS NULL OR expires_at>=CAST(SYSTIMESTAMP AS TIMESTAMP(9)))`,
  // 审核工单变更仅通知命中实时审核员白名单（JSON_TABLE 展开）的活跃账号
  moderation: `SELECT user_id FROM n_users u WHERE is_active=1 AND status='active' AND EXISTS (
    SELECT 1 FROM JSON_TABLE(:admins,'$[*]' COLUMNS(account VARCHAR2(512) PATH '$')) a
    WHERE a.account IN (LOWER(u.username),LOWER(u.email)))`
};

/**
 * 按 `user_id > :after` 键集分页拉取下一批受众用户 ID（每批最多 32 条）。
 * 每批独立获取并在 `finally` 中立即归还 Oracle 连接，避免在网络推送期间长时间占压连接池。
 */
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

// 启动时向未读提示队列注册真实推送处理器
export default defineNitroPlugin(() => {
  installUnreadDelivery(async hint => {
    if (hint.scope === 'user') return user(hint.id);
    let after = 0;
    // 为单次群体提示设置 5 秒墙钟预算，超时即止（客户端后续可通过 HTTP 汇总接口兜底对齐）
    const end = Date.now() + 5000;
    while (Date.now() < end) {
      const ids = await recipients(hint.scope, hint.id, after);
      // Release the page connection before revalidating individual devices.
      for (const id of ids) {
        // 防御非单调或非法 user_id 导致死循环，同时每推一人复检时间预算
        if (!Number.isSafeInteger(id) || id <= after || Date.now() >= end) return;
        await user(id);
        after = id;
      }
      // 不足满页 32 条说明受众已遍历完毕
      if (ids.length < 32) return;
    }
  });
});
