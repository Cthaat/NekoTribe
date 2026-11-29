import type { Connection } from 'oracledb';
import { v2ServiceUnavailable } from '~/server/utils/auth-entry-errors';
import { v2BadRequest, v2NotFound, v2One } from '~/server/utils/v2';
import type { ChannelReadVisibility } from './chat-thread-visibility';

export function threadRootFromBody(body: Record<string, unknown>): number | null {
  // Reserved independently of target existence or the draft write flag.
  if (Object.hasOwn(body, 'forward_from_message_id')) v2BadRequest('不支持转发消息');
  if (!Object.hasOwn(body, 'thread_root_id')) return null;
  const root = body.thread_root_id;
  if (process.env.NEKO_NUXT_CHAT_THREADS_WRITE_DRAFT !== '1' ||
      typeof root !== 'number' || !Number.isSafeInteger(root) || root <= 0) {
    v2BadRequest('thread_root_id 参数错误');
  }
  if (process.env.NEKO_NUXT_CHAT_THREADS_DRAFT !== '1') v2ServiceUnavailable();
  return root;
}

// The caller already holds the group and membership locks. Keep the message
// locks ordered and recheck all identities, scopes and visibility under them.
export async function lockChannelThreadReferences(
  connection: Connection, channelId: number, rootId: number | null, replyId: number | null,
  visibility: ChannelReadVisibility
): Promise<void> {
  const ids = [...new Set([rootId, replyId].filter((id): id is number => id !== null))].sort((a,b) => a - b);
  for (const id of ids) {
    const locked = await v2One(connection, `
      SELECT m.message_id FROM n_chat_messages m
      WHERE m.message_id=:message_id AND m.channel_id=:channel_id AND m.is_deleted=0
      FOR UPDATE OF m.is_deleted
    `, { message_id: id, channel_id: channelId });
    if (!locked) v2NotFound('聊天消息不存在');
  }
  for (const id of ids) {
    const row = await v2One(connection, `
      SELECT m.thread_root_id FROM n_chat_messages m
      WHERE m.message_id=:message_id AND m.channel_id=:channel_id
        AND m.is_deleted=0 ${visibility.predicate('m')}
    `, { message_id: id, channel_id: channelId, ...visibility.binds });
    if (!row || row.THREAD_ROOT_ID !== (id === rootId ? null : rootId)) {
      v2NotFound('聊天消息不存在');
    }
  }
}
