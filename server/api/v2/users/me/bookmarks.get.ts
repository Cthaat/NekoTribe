import { v2ListPosts } from '~/server/services/v2/posts';
import { defineV2Handler, v2Auth } from '~/server/utils/v2';
import { safeAuthEntry } from '~/server/utils/auth-entry-errors';

export default defineV2Handler(safeAuthEntry(async (event, connection) => {
  if (process.env.NEKO_BOOKMARK_COLLECTIONS_COMPILED === '1') {
    const { bookmarkCollectionFilter } = await import('~/server/services/v2/bookmark-collection-items');
    const filter = await bookmarkCollectionFilter(event, connection, v2Auth(event).userId);
    return v2ListPosts(event, connection, { mode: 'bookmarks', bookmarkFilter: filter ?? undefined });
  }
  return v2ListPosts(event, connection, { mode: 'bookmarks' });
}));
