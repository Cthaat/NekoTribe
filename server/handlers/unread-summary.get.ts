import { defineEventHandler, getRequestURL, setResponseHeader } from 'h3';
import type { H3Event } from 'h3';
import { getOracleConnection } from '../utils/oracle';
import { v2ServiceUnavailable } from '../utils/auth-entry-errors';
import { v2Auth, v2BadRequest, v2Forbidden, v2Ok } from '../utils/v2';
import { sampleUnreadSummary } from '../services/v2/unread-summary';

async function rejectParameters(event: H3Event) {
  if (getRequestURL(event).searchParams.size) v2BadRequest();
  const req = event.node.req;
  if (Number(req.headers['content-length']) > 0) v2BadRequest();
  // H3's JSON body helper only accepts methods with payload semantics. Inspect
  // the raw stream without accumulating a potentially unbounded chunked body.
  if (req.headers['transfer-encoding'] || req.httpVersionMajor >= 2) {
    for await (const chunk of req.iterator({ destroyOnReturn: false })) {
      if (chunk.length) { req.resume(); v2BadRequest(); }
    }
  }
}

export default defineEventHandler(async event => {
  setResponseHeader(event, 'Cache-Control', 'private, no-store');
  const { userId } = v2Auth(event);
  await rejectParameters(event);
  // Deliberately acquire outside the generic GET and Oracle SELECT caches.
  const db = await getOracleConnection().catch(v2ServiceUnavailable);
  let denied = false;
  try {
    const sample = await sampleUnreadSummary(db, userId).catch(v2ServiceUnavailable);
    if (!sample) { denied = true; return v2Forbidden(); }
    return v2Ok(sample);
  } finally {
    try { await db.close(); } catch { if (!denied) v2ServiceUnavailable(); }
  }
});
