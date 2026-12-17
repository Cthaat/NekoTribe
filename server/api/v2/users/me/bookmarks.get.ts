// GET /api/v2/users/me/bookmarks 路由入口：分页查询当前登录用户的收藏帖子列表。
// 当启用 `NEKO_BOOKMARK_COLLECTIONS_COMPILED=1` 时，按需动态加载收藏夹过滤服务以支持按指定收藏夹或未归类筛选；
// 否则直接以 `{ mode: 'bookmarks' }` 委托 `v2ListPosts`。
import { v2ListPosts } from '~/server/services/v2/posts';
import { defineV2Handler, v2Auth } from '~/server/utils/v2';
import { safeAuthEntry } from '~/server/utils/auth-entry-errors';

export default defineV2Handler(safeAuthEntry(async (event, connection) => {
  // 特性门控：仅在编译/开启收藏夹功能时延迟导入过滤模块，解析并校验当前用户的收藏夹筛选条件
  if (process.env.NEKO_BOOKMARK_COLLECTIONS_COMPILED === '1') {
    const { bookmarkCollectionFilter } = await import('~/server/services/v2/bookmark-collection-items');
    const filter = await bookmarkCollectionFilter(event, connection, v2Auth(event).userId);
    return v2ListPosts(event, connection, { mode: 'bookmarks', bookmarkFilter: filter ?? undefined });
  }
  return v2ListPosts(event, connection, { mode: 'bookmarks' });
}));
