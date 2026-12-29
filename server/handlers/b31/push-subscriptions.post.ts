import { defineEventHandler, getHeader } from 'h3';
import { b31UpsertPushSubscription } from '../../services/b31/oracle-store';
import { b31HandlerGate } from '../../utils/b31-draft';
import { v2Auth, v2Body, v2Ok } from '../../utils/v2';

export default defineEventHandler(async event => {
  b31HandlerGate(event);
  const auth = v2Auth(event);
  const body = await v2Body(event);
  const record = await b31UpsertPushSubscription(event, auth.userId, {
    platform: body.platform,
    deviceToken: body.deviceToken,
    endpoint: body.endpoint,
    keys: body.keys,
    userAgent: body.userAgent ?? getHeader(event, 'user-agent')
  });
  return v2Ok(record);
});
