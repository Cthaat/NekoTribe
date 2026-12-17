import { defineEventHandler } from 'h3';
import { b31Unprocessable } from '../../services/b31/errors';
import { b31CreatePostThread } from '../../services/b31/oracle-store';
import { b31HandlerGate } from '../../utils/b31-draft';
import { v2Auth, v2Body, v2Ok } from '../../utils/v2';

export default defineEventHandler(async event => {
  b31HandlerGate(event);
  const auth = v2Auth(event);
  const body = await v2Body(event);
  const vis = body.visibility === 'followers' || body.visibility === 'private' ? body.visibility : 'public';
  if (!Array.isArray(body.items)) b31Unprocessable('items 必须为数组');
  return v2Ok(await b31CreatePostThread(event, auth.userId, body.items, vis));
});
