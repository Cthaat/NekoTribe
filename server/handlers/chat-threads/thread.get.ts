import { defineEventHandler, getRouterParam, setResponseHeader } from 'h3';
import { chatThreadId, chatThreadPage, v2ReadChatThread } from '~/server/services/v2/chat-thread-read';
import { v2ServiceUnavailable } from '~/server/utils/auth-entry-errors';
import { v2Auth, v2Connection, v2NotFound } from '~/server/utils/v2';

export default defineEventHandler(async event => {
  setResponseHeader(event, 'Cache-Control', 'private, no-store');
  if (process.env.NEKO_NUXT_CHAT_THREADS_DRAFT !== '1') v2NotFound('话题不存在');
  const { userId } = v2Auth(event);
  const channelId = chatThreadId(getRouterParam(event, 'channel_id'));
  const rootId = chatThreadId(getRouterParam(event, 'message_id'));
  const page = chatThreadPage(event);
  const connection = await v2Connection(event).catch(() => v2ServiceUnavailable());
  let result: Awaited<ReturnType<typeof v2ReadChatThread>> = null;
  try {
    result = await v2ReadChatThread(connection, userId, channelId, rootId, page);
  } finally {
    try { await connection.close(); }
    catch { if (result) v2ServiceUnavailable(); }
  }
  if (!result) v2NotFound('话题不存在');
  return result;
});
