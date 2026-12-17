// GET /api/v2/users/me/likes 路由入口：分页查询当前登录用户点赞过的帖子列表。
// 经 `defineV2Handler` 与 `safeAuthEntry` 包装，固定传入 `{ mode: 'likes' }` 委托 `v2ListPosts`。
import { v2ListPosts } from '~/server/services/v2/posts';
import { defineV2Handler } from '~/server/utils/v2';
import { safeAuthEntry } from '~/server/utils/auth-entry-errors';

export default defineV2Handler(safeAuthEntry((event, connection) =>
  v2ListPosts(event, connection, { mode: 'likes' })
));
