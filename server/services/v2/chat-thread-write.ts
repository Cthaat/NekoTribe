/**
 * 频道消息线程写入校验与并发加锁模块。
 * 负责发消息请求体的严格解析（防 `thread_root_id` 精度或格式绕过）、
 * 线程写入开关守卫，以及按确定顺序对根消息与被引用消息执行行锁和归属一致性断言。
 */
import type { Connection } from 'oracledb';
import { v2ServiceUnavailable } from '~/server/utils/auth-entry-errors';
import { v2BadRequest, v2NotFound, v2One, v2Rows } from '~/server/utils/v2';
import type { ChannelReadVisibility } from './chat-thread-visibility';

/**
 * 解析频道发消息 JSON 请求体。
 * 借助 Node 22 reviver 的原始字面量 `context.source`，拦截科学计数法、小数或非纯正整数形式的 `thread_root_id`（置为 null 交由下游报错）。
 */
export function parseChannelMessageBody(raw: string): unknown {
  // Node 22 supplies the original numeric token before precision is lost.
  return JSON.parse(raw, (key: string, value: unknown, context?: { source?: string }) => {
    if (key === 'thread_root_id' && typeof value === 'number' &&
        !/^[1-9][0-9]*$/.test(context?.source ?? '')) return null;
    return value;
  });
}

/**
 * 从请求体中提取并校验 `thread_root_id`。
 * 显式拦截预留但未开放的 `forward_from_message_id` 字段，并在线程写入特性被环境变量禁用时返回 503。
 */
export function threadRootFromBody(body: Record<string, unknown>): number | null {
  // Reserved independently of target existence or the draft write flag.
  if (Object.hasOwn(body, 'forward_from_message_id')) v2BadRequest('不支持转发消息');
  if (!Object.hasOwn(body, 'thread_root_id')) return null;
  const root = body.thread_root_id;
  if (typeof root !== 'number' || !Number.isSafeInteger(root) || root <= 0) {
    v2BadRequest('thread_root_id 参数错误');
  }
  if (process.env.NEKO_NUXT_CHAT_THREADS_WRITE_DRAFT === '0' ||
      process.env.NEKO_NUXT_CHAT_THREADS_DRAFT === '0') v2ServiceUnavailable();
  return root;
}

/** 收集并去重待校验的根消息与引用消息 ID，按升序排序以确保多行加锁顺序一致、避免死锁。 */
function threadReferenceIds(rootId: number | null, replyId: number | null): number[] {
  return [...new Set([rootId, replyId].filter((id): id is number => id !== null))].sort((a, b) => a - b);
}

// The caller already holds the group and membership locks.
/**
 * 对当前发消息引用的根消息与回复目标消息加行锁（`FOR UPDATE OF m.is_deleted`）。
 * 防止在校验通过到插入新消息的间隙，目标消息被其他并发事务软删除。
 */
export async function lockChannelThreadReferences(
  connection: Connection, channelId: number, groupId: number, rootId: number | null, replyId: number | null
): Promise<void> {
  const ids = threadReferenceIds(rootId, replyId);
  for (const id of ids) {
    const locked = await v2One(connection, `
      SELECT m.message_id FROM n_chat_messages m
      WHERE m.message_id=:message_id AND m.channel_id=:channel_id AND m.group_id=:group_id AND m.is_deleted=0
      FOR UPDATE OF m.is_deleted
    `, { message_id: id, channel_id: channelId, group_id: groupId });
    if (!locked) v2NotFound('聊天消息不存在');
  }
}

/**
 * 在单条 Oracle 查询快照中断言线程根消息与被引用消息的可见性及层级归属：
 * - `rootId` 本身必须为顶层消息（`THREAD_ROOT_ID === null`）；
 * - 若同时指定 `replyId`，其必须处于同一线程中（顶层引用要求 `null`，线程内引用要求等于 `rootId`）。
 */
export async function assertChannelThreadReferences(
  connection: Connection, channelId: number, groupId: number, rootId: number | null, replyId: number | null,
  visibility: ChannelReadVisibility
): Promise<void> {
  const ids = threadReferenceIds(rootId, replyId);
  if (!ids.length) return;
  const predicate = rootId === null ? visibility.quotePredicate('m') : visibility.threadPredicate('m');
  // Check the root and quote in a single Oracle statement snapshot.
  const rows = await v2Rows(connection, `
    SELECT m.message_id, m.thread_root_id FROM n_chat_messages m
    WHERE m.message_id IN (:first_target, :second_target) AND m.channel_id=:channel_id
      AND m.group_id=:group_id AND m.is_deleted=0 ${predicate}
  `, { first_target: ids[0], second_target: ids[1] ?? ids[0], channel_id: channelId, group_id: groupId, ...visibility.binds });
  const valid = ids.every(id => rows.some(row =>
    row.MESSAGE_ID === id && row.THREAD_ROOT_ID === (id === rootId ? null : rootId)));
  if (!valid) v2NotFound('聊天消息不存在');
}
