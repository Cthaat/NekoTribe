import { defineEventHandler, setResponseHeader } from 'h3';
import { callHistoryQuery, v2ReadCallHistory } from '~/server/services/v2/call-history-read';
import { withChatDiscoveryConnection } from '~/server/services/v2/chat-discovery-read';
import { callHistoryDraftEnabled } from '~/server/utils/chat-discovery-routes';
import { v2Auth, v2NotFound } from '~/server/utils/v2';

export default defineEventHandler(event => {
  setResponseHeader(event, 'Cache-Control', 'private, no-store');
  if (!callHistoryDraftEnabled()) v2NotFound('资源不存在');
  const { userId } = v2Auth(event);
  const query = callHistoryQuery(event);
  return withChatDiscoveryConnection(event, connection => v2ReadCallHistory(connection, userId, query));
});
