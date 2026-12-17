// DELETE /api/v2/posts/:id/likes 路由入口：取消当前用户对指定帖子的点赞。
// 经 `defineV2Handler` 与 `safeAuthEntry` 统一托管连接和公开错误白名单，
// 用 `v2SafeRouterId` 校验路径 `id` 后以 `liked = false` 委托 `v2LikePost` 执行幂等取消点赞。
import { v2LikePost } from '~/server/services/v2/posts';
import { defineV2Handler } from '~/server/utils/v2';
import { v2SafeRouterId } from '~/server/utils/router-id';
import { safeAuthEntry } from '~/server/utils/auth-entry-errors';

export default defineV2Handler(safeAuthEntry((event, connection) =>
  v2LikePost(event, connection, v2SafeRouterId(event, 'id'), false)
));
