// GET /api/v2/posts/:id/replies 路由入口：分页查询指定帖子的回复贴列表。
// 经 `defineV2Handler` 与 `safeAuthEntry` 包装，用 `v2SafeRouterId` 校验路径 `id` 后，
// 以 `mode: 'replies'` 与 `post_id` 委托通用帖子列表服务 `v2ListPosts`。
import { v2ListPosts } from '~/server/services/v2/posts';
import {
  defineV2Handler
} from '~/server/utils/v2';
import { v2SafeRouterId } from '~/server/utils/router-id';
import { safeAuthEntry } from '~/server/utils/auth-entry-errors';

export default defineV2Handler(safeAuthEntry((event, connection) =>
  v2ListPosts(event, connection, {
    mode: 'replies',
    post_id: v2SafeRouterId(event, 'id')
  })
));
