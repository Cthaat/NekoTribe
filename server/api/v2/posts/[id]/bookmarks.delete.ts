// DELETE /api/v2/posts/:id/bookmarks
// 取消当前登录用户对指定帖子的收藏（幂等操作，并在事务内校验帖子互动可见性）。
// 经 `defineV2Handler` 与 `safeAuthEntry` 托管连接并清洗异常；若启用收藏夹特性开关则走收藏夹感知删除路径以级联清理映射，否则回退基础收藏删除。
import { v2BookmarkPost } from '~/server/services/v2/posts';
import { defineV2Handler, v2Auth } from '~/server/utils/v2';
import { v2SafeRouterId } from '~/server/utils/router-id';
import { safeAuthEntry } from '~/server/utils/auth-entry-errors';

export default defineV2Handler(safeAuthEntry(async (event, connection) => {
  const postId = v2SafeRouterId(event, 'id');
  // 收藏夹特性已编译启用时，动态委托收藏夹感知写路径（先删收藏夹映射再删主收藏，保证两表一致）
  if (process.env.NEKO_BOOKMARK_COLLECTIONS_COMPILED === '1') {
    const { writeCollectionAwareBookmark } = await import('~/server/services/v2/bookmark-collection-items');
    return writeCollectionAwareBookmark(connection, v2Auth(event).userId, postId, false);
  }
  // 未启用收藏夹特性时回退基础帖子收藏写路径
  return v2BookmarkPost(event, connection, postId, false);
}));
