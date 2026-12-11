import { v2BookmarkPost } from '~/server/services/v2/posts';
import { defineV2Handler, v2Auth } from '~/server/utils/v2';
import { v2SafeRouterId } from '~/server/utils/router-id';
import { safeAuthEntry } from '~/server/utils/auth-entry-errors';

export default defineV2Handler(safeAuthEntry(async (event, connection) => {
  const postId = v2SafeRouterId(event, 'id');
  if (process.env.NEKO_BOOKMARK_COLLECTIONS_COMPILED === '1') {
    const { writeCollectionAwareBookmark } = await import('~/server/services/v2/bookmark-collection-items');
    return writeCollectionAwareBookmark(connection, v2Auth(event).userId, postId, false);
  }
  return v2BookmarkPost(event, connection, postId, false);
}));
