import { defineEventHandler, getRouterParam, setResponseHeader } from 'h3';
import { chatDiscoveryId, withChatDiscoveryConnection } from '~/server/services/v2/chat-discovery-read';
import { chatThreadPage, v2ReadChatThread } from '~/server/services/v2/chat-thread-read';
import { v2Auth, v2NotFound } from '~/server/utils/v2';

export default defineEventHandler(async event => {
  setResponseHeader(event, 'Cache-Control', 'private, no-store');
  if (process.env.NEKO_NUXT_CHAT_THREADS_DRAFT !== '1') v2NotFound('话题不存在');
  const { userId } = v2Auth(event);
  const channelId = chatDiscoveryId(getRouterParam(event, 'channel_id'));
  const rootId = chatDiscoveryId(getRouterParam(event, 'message_id'));
  const page = chatThreadPage(event);
  const result = await withChatDiscoveryConnection(
    event, connection => v2ReadChatThread(connection, userId, channelId, rootId, page)
  );
  if (!result) v2NotFound('话题不存在');
  return result;
});
