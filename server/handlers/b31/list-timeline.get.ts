import { defineEventHandler, getRouterParam } from 'h3';
import { b31Unprocessable } from '../../services/b31/errors';
import { defaultPostThreadStore } from '../../services/b31/post-threads';
import { defaultUserListStore } from '../../services/b31/user-lists';
import { b31HandlerGate } from '../../utils/b31-draft';
import { v2Auth, v2Ok } from '../../utils/v2';

export default defineEventHandler(event => {
  b31HandlerGate(event);
  const auth = v2Auth(event);
  const id = Number(getRouterParam(event, 'id'));
  if (!Number.isInteger(id) || id <= 0) b31Unprocessable('无效列表 ID');
  return v2Ok(defaultUserListStore.timeline(id, auth.userId, defaultPostThreadStore.getAllByAuthor(auth.userId)));
});
