import { v2CreateBookmarkCollection } from '~/server/services/v2/bookmark-collections';
import { safeAuthEntry } from '~/server/utils/auth-entry-errors';
import { defineV2Handler } from '~/server/utils/v2';

export default defineV2Handler(safeAuthEntry((event, connection) =>
  v2CreateBookmarkCollection(event, connection)
));
