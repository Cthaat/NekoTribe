import { v2RevokeOtherSessions, v2RevokeSession } from '~/server/services/v2/auth';
import { defineV2Handler } from '~/server/utils/v2';

const SESSIONS_PREFIX = '/api/v2/auth/sessions/';

export default defineV2Handler((event, connection) => {
  const rawPath = (event.node.req.originalUrl || event.node.req.url || '').split('?', 1)[0] ?? '';
  const rawSegment = rawPath.startsWith(SESSIONS_PREFIX)
    ? rawPath.slice(SESSIONS_PREFIX.length).replace(/\/+$/, '')
    : '';
  if (rawSegment && !rawSegment.includes('/') && rawSegment !== 'others') {
    return v2RevokeSession(event, connection, rawSegment);
  }
  return v2RevokeOtherSessions(event, connection);
});
