// POST /api/v2/posts/:id/likes 路由入口：为指定帖子点赞。
// 经 `defineV2Handler` 与 `safeAuthEntry` 托管数据库连接与错误脱敏，
// 校验正整数路径参数 `id` 后以 `liked = true` 委托 `v2LikePost` 执行幂等点赞并校验互动可见性。
import { v2LikePost } from '~/server/services/v2/posts';
import { defineV2Handler } from '~/server/utils/v2';
import { v2SafeRouterId } from '~/server/utils/router-id';
import { safeAuthEntry } from '~/server/utils/auth-entry-errors';

export default defineV2Handler(safeAuthEntry((event, connection) =>
  v2LikePost(event, connection, v2SafeRouterId(event, 'id'), true)
));
