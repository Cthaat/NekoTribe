import { defineEventHandler } from 'h3';
import { defaultUserListStore } from '../../services/b31/user-lists';
import { b31HandlerGate } from '../../utils/b31-draft';
import { v2Auth, v2Ok } from '../../utils/v2';

export default defineEventHandler(event => {
  b31HandlerGate(event);
  const auth = v2Auth(event);
  return v2Ok(defaultUserListStore.ownedLists(auth.userId));
});
