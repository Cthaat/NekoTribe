import { v2RevokeSession } from '~/server/services/v2/auth';
import { defineV2Handler, v2RouterParam } from '~/server/utils/v2';

const SESSIONS_PREFIX = '/api/v2/auth/sessions/';

export default defineV2Handler((event, connection) => {
  const rawPath = (event.node.req.originalUrl || event.node.req.url || '').split('?', 1)[0] ?? '';
  const rawId = rawPath.startsWith(SESSIONS_PREFIX) ? rawPath.slice(SESSIONS_PREFIX.length) : '';
  const sessionId = rawId && !rawId.includes('/') ? rawId : v2RouterParam(event, 'id');
  return v2RevokeSession(event, connection, sessionId);
});
