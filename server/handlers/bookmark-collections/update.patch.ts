import { v2UpdateBookmarkCollection } from '~/server/services/v2/bookmark-collections';
import { safeAuthEntry } from '~/server/utils/auth-entry-errors';
import { defineV2Handler } from '~/server/utils/v2';
import { v2SafeRouterId } from '~/server/utils/router-id';

export default defineV2Handler(safeAuthEntry((event, connection) =>
  v2UpdateBookmarkCollection(event, connection, v2SafeRouterId(event, 'id'))
));
