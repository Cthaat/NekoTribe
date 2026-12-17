import { defineEventHandler, getRouterParam } from 'h3';
import { b31Unprocessable } from '../../services/b31/errors';
import { b31GetPostThread } from '../../services/b31/oracle-store';
import { b31HandlerGate } from '../../utils/b31-draft';
import { v2Auth, v2Ok } from '../../utils/v2';

export default defineEventHandler(async event => {
  b31HandlerGate(event);
  const auth = v2Auth(event);
  const id = Number(getRouterParam(event, 'id'));
  if (!Number.isInteger(id) || id <= 0) b31Unprocessable('无效帖子 ID');
  return v2Ok(await b31GetPostThread(event, id, auth.userId));
});
