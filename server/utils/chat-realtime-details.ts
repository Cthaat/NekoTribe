/**
 * 聊天实时细粒度事件（输入态与私聊已读回执）契约常量与载荷严格校验器。
 * 依据 `chat-realtime-details.json` 策略规范，供 WebSocket 网关与跨节点事件消费端校验事件结构，
 * 拒绝未知字段、非法实体 ID 或同时携带私聊与频道 ID 的歧义作用域。
 */
import policy from '../../specifications/requirements/chat-realtime-details.json';

/** 客户端上报输入态的最小节流间隔（毫秒） */
export const typingMinIntervalMs = policy.typing_min_interval_ms;
/** 输入态指示器在服务端/客户端的自动过期时间（毫秒） */
export const typingTtlMs = policy.typing_ttl_ms;

/** 支持的输入态事件类型 */
export type TypingEvent = 'typing_start' | 'typing_stop';
/** 输入态所属作用域：私聊会话与群聊频道二选一互斥 */
type TypingScope = { conversation_id: number } | { channel_id: number };
/** 服务端广播的输入态事件数据结构 */
type TypingData = TypingScope & { user_id: number };
/** 私聊已读回执更新事件数据结构 */
type ReadData = { conversation_id: number; reader_id: number; last_read_message_id: number };

/** 校验值是否为非数组普通对象 */
const record = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);
/** 校验值是否为正安全整数实体 ID */
const id = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) && value > 0;

/** 类型守卫：判断事件类型是否为输入态开始/停止事件 */
export const isTypingEvent = (type: unknown): type is TypingEvent => type === 'typing_start' || type === 'typing_stop';

/** 提取互斥的输入态作用域：必须且只能存在 `conversation_id` 或 `channel_id` 之一 */
function typingScope(data: Record<string, unknown>): TypingScope | null {
  if (id(data.conversation_id) && data.channel_id === undefined) return { conversation_id: data.conversation_id };
  if (id(data.channel_id) && data.conversation_id === undefined) return { channel_id: data.channel_id };
  return null;
}

/** 校验客户端上行的输入态载荷：必须是仅含单个合法作用域键的对象，防止冗余字段注入 */
export function typingInput(data: unknown): TypingScope | null {
  return record(data) && Object.keys(data).length === 1 ? typingScope(data) : null;
}

/** 校验事件对象的所有键均在允许白名单内（额外放行用于多实例去重的非空 `server_id`） */
function eventFields(data: Record<string, unknown>, fields: string[]): boolean {
  return Object.keys(data).every(key => key === 'server_id' || fields.includes(key)) &&
    (data.server_id === undefined || typeof data.server_id === 'string' && data.server_id.length > 0);
}

/**
 * 解析并严格校验聊天实时详情事件（输入态与私聊已读更新）。
 * 返回值三态约定：
 * - 合法事件：返回归一化后的 `{ typing }` 或 `{ read }` 对象；
 * - 属于已知事件类型但载荷不合规：返回 `null`（调用方应丢弃）；
 * - 非本模块处理的事件类型：返回 `undefined`（交由其他事件分支处理）。
 */
export function parseChatRealtimeDetail(type: unknown, data: unknown): { typing: TypingData } | { read: ReadData } | null | undefined {
  if (isTypingEvent(type)) {
    if (!record(data) || !id(data.user_id) || !eventFields(data, ['conversation_id', 'channel_id', 'user_id'])) return null;
    const scope = typingScope(data);
    return scope && { typing: { ...scope, user_id: data.user_id } };
  }
  if (type === 'direct_read_updated') {
    if (!record(data) || !eventFields(data, ['conversation_id', 'reader_id', 'last_read_message_id']) ||
        !id(data.conversation_id) || !id(data.reader_id) || !id(data.last_read_message_id)) return null;
    return { read: { conversation_id: data.conversation_id, reader_id: data.reader_id, last_read_message_id: data.last_read_message_id } };
  }
  return undefined;
}
