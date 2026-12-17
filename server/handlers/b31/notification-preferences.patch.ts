import { defineEventHandler } from 'h3';
import { b31PatchNotificationPreferences } from '../../services/b31/oracle-store';
import { b31HandlerGate } from '../../utils/b31-draft';
import { v2Auth, v2Body, v2Ok } from '../../utils/v2';

export default defineEventHandler(async event => {
  b31HandlerGate(event);
  const auth = v2Auth(event);
  const body = await v2Body(event);
  return v2Ok(await b31PatchNotificationPreferences(event, auth.userId, body));
});
