import { defineEventHandler, setResponseHeader } from 'h3';
import { withChatDiscoveryConnection } from '~/server/services/v2/chat-discovery-read';
import { chatGlobalSearchQuery, v2SearchChatMessages } from '~/server/services/v2/chat-global-search';
import { chatSearchDraftEnabled } from '~/server/utils/chat-discovery-routes';
import { v2Auth, v2NotFound } from '~/server/utils/v2';

export default defineEventHandler(event => {
  setResponseHeader(event, 'Cache-Control', 'private, no-store');
  if (!chatSearchDraftEnabled()) v2NotFound('资源不存在');
  const { userId } = v2Auth(event);
  const query = chatGlobalSearchQuery(event);
  return withChatDiscoveryConnection(event, connection => v2SearchChatMessages(connection, userId, query));
});
