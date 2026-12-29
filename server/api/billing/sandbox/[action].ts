import type { Connection } from 'oracledb';
import { defineEventHandler, getCookie, getHeader, getRouterParam, readRawBody, setResponseHeader, setResponseStatus, type H3Event } from 'h3';
import { useRuntimeConfig } from '#imports';
import { BillingError, billingSandbox, maxWebhookBytes } from '../../../services/billing/subscription-state-machine';
import { verifyV2SessionToken } from '../../../utils/auth-session-token';
import { readActiveSession } from '../../../utils/auth-session';

// This optional route is outside /api/v2. Recheck the access token and active session here.
async function accountFor(event: H3Event): Promise<number> {
  const token = getCookie(event, 'access_token') ||
    /^Bearer ([^\s,]+)$/i.exec(getHeader(event, 'authorization') ?? '')?.[1];
  if (!token) throw new BillingError(401);
  const claims = verifyV2SessionToken(token, String(useRuntimeConfig(event).accessSecret ?? ''), 'access');
  if (!claims?.sessionId || !claims.jti) throw new BillingError(401);
  // A non-simple header both prevents form submissions and binds writes to the account shown.
  const site = getHeader(event, 'sec-fetch-site');
  if ((site && site !== 'same-origin') || getHeader(event, 'x-neko-billing-account') !== String(claims.userId)) {
    throw new BillingError(403);
  }
  const connection: Connection = await event.context.getOracleConnection();
  try {
    const { userId, sessionId, jti } = claims;
    if (!await readActiveSession(connection, { userId, sessionId, jti })) throw new BillingError(401);
    return userId;
  } finally {
    await connection.close();
  }
}

export default defineEventHandler(async event => {
  setResponseHeader(event, 'Cache-Control', 'private, no-store');
  try {
    const sandbox = billingSandbox();
    const action = getRouterParam(event, 'action');
    if (event.method === 'GET' && action === 'status') return sandbox.snapshot(await accountFor(event));
    if (event.method !== 'POST') throw new BillingError(400);
    if (action === 'webhook') {
      const size = Number(getHeader(event, 'content-length'));
      if (!Number.isSafeInteger(size) || size < 1 || size > maxWebhookBytes || getHeader(event, 'transfer-encoding')) {
        throw new BillingError(413);
      }
      const raw = await readRawBody(event, false);
      if (!raw || raw.length !== size) throw new BillingError(400);
      return sandbox.webhook(raw, getHeader(event, 'x-neko-billing-timestamp') ?? '',
        getHeader(event, 'x-neko-billing-signature') ?? '');
    }
    if (action !== 'start' && action !== 'activate' && action !== 'cancel') throw new BillingError(400);
    return sandbox.act(await accountFor(event), action, getHeader(event, 'x-neko-billing-order'));
  } catch (error) {
    const status = error instanceof BillingError ? error.statusCode : 503;
    setResponseStatus(event, status);
    return { sandbox: false, code: status === 501 ? 'BILLING_SANDBOX_DISABLED' : 'BILLING_SANDBOX_REJECTED' };
  }
});
