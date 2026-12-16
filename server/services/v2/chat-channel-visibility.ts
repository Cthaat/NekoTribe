/**
 * 群组聊天频道与消息可见性规则模块。
 * 提供时区偏移量校验、部署时钟证据检查，以及频道成员准入、入群时间窗口、
 * 双向拉黑过滤和线程父子一致性约束等共享 SQL 片段，供全局搜索与线程读取复用。
 */

// 合法 UTC 偏移量正则：匹配 -12:00 至 +14:00 范围内的 ±HH:MM 格式。
const offsetPattern = /^(?:[+-](?:0[0-9]|1[01]):[0-5][0-9]|-12:00|\+1[2-3]:[0-5][0-9]|\+14:00)$/;

/** 校验偏移量字符串是否为严格的 6 字符合法 UTC 偏移格式（例如 `+08:00`）。 */
export function isChatOffset(offset: string | undefined): offset is string {
  return offset?.length === 6 && offsetPattern.test(offset);
}

/**
 * 读取并校验环境变量中声明的频道与成员时钟配置。
 * 仅当入群时间来源、访问窗口证明标志及双时区偏移均通过校验时返回配置，否则返回 null。
 */
export function verifiedChannelClock() {
  // These flags require deployment evidence for both clocks and the current grant.
  if (process.env.NEKO_NUXT_CHAT_THREAD_JOIN_SOURCE !== 'verified-joined-at' ||
      process.env.NEKO_NUXT_CHAT_THREAD_ACCESS_WINDOWS !== 'verified-current-channel-grants') return null;
  const channelOffset = process.env.NEKO_NUXT_CHAT_THREAD_UTC_OFFSET;
  const memberOffset = process.env.NEKO_NUXT_CHAT_MEMBER_UTC_OFFSET;
  return isChatOffset(channelOffset) && isChatOffset(memberOffset) ? { channelOffset, memberOffset } : null;
}

/** 允许访问私有频道的群组管理角色 SQL 枚举片段。 */
export const channelManagementRoles = "'owner', 'admin', 'moderator'";

/** 关联频道、所属群组与当前查看者（`:user_id`）成员关系的 FROM/JOIN 片段。 */
export const channelMemberFrom = `
    FROM n_chat_channels c
    JOIN n_groups g ON g.group_id = c.group_id
    JOIN n_group_members gm
      ON gm.group_id = c.group_id
     AND gm.user_id = :user_id`;

/** 频道未删除、群组处于激活状态且成员为正常或禁言状态（仍具只读权限）的基础准入条件。 */
export const channelMemberEligibility = `c.is_deleted = 0
      AND g.is_active = 1
      AND g.is_deleted = 0
      AND gm.status IN ('active', 'muted')`;

// Both readers supply the current membership window for the message's channel.
/** 将频道消息本地创建时间按 `:channel_offset` 转换为 UTC 时间戳的 SQL 表达式。 */
export const channelMessageUtc = 'SYS_EXTRACT_UTC(FROM_TZ(m.created_at, :channel_offset))';

/**
 * 频道消息可读条件：消息未删除、创建时间不早于当前成员入群 UTC 时间，
 * 且查看者与消息作者之间不存在任意方向的拉黑关系。
 */
export const channelMessageEligibility = `m.is_deleted = 0 AND ${channelMessageUtc} >= membership.joined_utc
  AND NOT EXISTS (
    SELECT 1 FROM n_user_blocks b
    WHERE (b.user_id = :user_id AND b.target_user_id = m.author_id)
       OR (b.user_id = m.author_id AND b.target_user_id = :user_id)
  )`;

/**
 * 基于 `eligible_channel` CTE 产出最终可读消息集合：
 * 普通顶层消息直接放行；线程回复仅在其所属同频道同群组的顶层根消息同样可读时才可见，防止孤儿回复泄露。
 */
export const readableChannelMessages = `
  SELECT e.* FROM eligible_channel e
  WHERE e.thread_root_id IS NULL OR EXISTS (
    SELECT 1 FROM eligible_channel parent
    WHERE parent.message_id = e.thread_root_id AND parent.channel_id = e.channel_id AND parent.group_id = e.group_id
      AND parent.thread_root_id IS NULL
  )`;
