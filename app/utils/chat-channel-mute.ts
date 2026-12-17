/**
 * 聊天频道静音状态回执校验工具。
 * 职责：在聊天静音切换接口返回后，验证服务端回执与目标频道严格匹配，
 * 防止并发切频道或格式异常的响应错误改写本地静音状态。
 */

/**
 * 校验静音切换接口返回的回执对象，确认其归属 `channelId` 且 `is_muted` 为布尔值。
 * 校验通过返回服务端确认后的静音状态；否则抛出 `INVALID_CHAT_MUTE_RECEIPT`。
 */
export function confirmedChannelMute(channelId: number, value: unknown): boolean {
  if (value && typeof value === 'object' && 'channel_id' in value && value.channel_id === channelId &&
      'is_muted' in value && typeof value.is_muted === 'boolean') return value.is_muted;
  throw new Error('INVALID_CHAT_MUTE_RECEIPT');
}
