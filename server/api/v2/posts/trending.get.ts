// GET /api/v2/posts/trending 路由入口：获取热门趋势帖子分页列表。
// 经 `defineV2Handler` 与 `safeAuthEntry` 包装后，固定传入 `{ mode: 'trending' }` 委托 `v2ListPosts`。
import { v2ListPosts } from '~/server/services/v2/posts';
import { defineV2Handler } from '~/server/utils/v2';
import { safeAuthEntry } from '~/server/utils/auth-entry-errors';

export default defineV2Handler(safeAuthEntry((event, connection) =>
  v2ListPosts(event, connection, { mode: 'trending' })
));
