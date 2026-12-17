/**
 * 聊天频道已读游标与未读数确认工具。
 * 职责：从当前展示的消息列表中推导本地已读水位线，并校验服务端返回的已读回执，
 * 保证本地未读计数仅在回执频道匹配且服务端已读游标不回退时才被采纳。
 */

/**
 * 计算当前已展示消息集合中的最大安全整数消息 ID 作为已读游标。
 * 过滤非法或非正整数 ID；列表为空或无合法 ID 时返回 `0`。
 */
export function displayedChatCursor(messages: readonly { id: number }[]): number {
  return messages.reduce((cursor, { id }) => Number.isSafeInteger(id) && id > cursor ? id : cursor, 0);
}

/**
 * 校验服务端已读回执，确认频道匹配、确认游标已覆盖本地 `cursor` 且未读数为非负安全整数。
 * 满足不变量时返回服务端确认的未读数；否则返回 `null`，避免陈旧或错位回执覆盖本地计数。
 */
export function confirmedChatUnread(channel: number, cursor: number, receipt: unknown): number | null {
  if (!receipt || typeof receipt !== 'object') return null;
  const { channel_id, last_read_message_id, unread_count } = receipt as Record<string, unknown>;
  // 拒绝错频道、游标滞后于本次上报或未读数非法的回执
  if (channel_id !== channel || typeof last_read_message_id !== 'number' ||
      !Number.isSafeInteger(last_read_message_id) || last_read_message_id < cursor ||
      typeof unread_count !== 'number' || !Number.isSafeInteger(unread_count) || unread_count < 0) return null;
  return unread_count;
}
