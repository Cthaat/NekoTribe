import { v2BookmarkGroupPost } from '~/server/services/v2/group-post-bookmarks';
import { defineV2Handler } from '~/server/utils/v2';
import { safeAuthEntry } from '~/server/utils/auth-entry-errors';

export default defineV2Handler(safeAuthEntry((event, connection) =>
  v2BookmarkGroupPost(event, connection, false)
));
