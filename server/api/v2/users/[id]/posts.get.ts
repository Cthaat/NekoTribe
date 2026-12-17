// GET /api/v2/users/:id/posts 路由入口：分页查询指定用户主页下对当前查看者可见的帖子列表。
// 经 `defineV2Handler` 与 `safeAuthEntry` 包装，用 `v2SafeRouterId` 校验路径 `id` 后以 `mode: 'user'` 委托 `v2ListPosts`。
import { v2ListPosts } from '~/server/services/v2/posts';
import { defineV2Handler } from '~/server/utils/v2';
import { v2SafeRouterId } from '~/server/utils/router-id';
import { safeAuthEntry } from '~/server/utils/auth-entry-errors';

export default defineV2Handler(safeAuthEntry((event, connection) =>
  v2ListPosts(event, connection, {
    mode: 'user',
    user_id: v2SafeRouterId(event, 'id')
  })
));
