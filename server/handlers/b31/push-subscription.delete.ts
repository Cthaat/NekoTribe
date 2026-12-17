import { defineEventHandler, getRouterParam } from 'h3';
import { b31DeletePushSubscription } from '../../services/b31/oracle-store';
import { b31HandlerGate } from '../../utils/b31-draft';
import { v2Auth, v2Ok, v2Unprocessable } from '../../utils/v2';

export default defineEventHandler(async event => {
  b31HandlerGate(event);
  const auth = v2Auth(event);
  const id = getRouterParam(event, 'id');
  if (!id) v2Unprocessable('缺少订阅 ID');
  return v2Ok(await b31DeletePushSubscription(event, auth.userId, id));
});
