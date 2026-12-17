// GET /api/v2/posts/:id/likes 路由入口：分页查询指定帖子的点赞用户列表。
// 经 `defineV2Handler` 托管连接与 `safeAuthEntry` 清洗异常后，直接委托 `v2PostLikesUsers`
// 完成登录态校验、路由 `id` 解析、帖子可见性检查与 `private, no-store` 响应输出。
import { v2PostLikesUsers } from '~/server/services/v2/post-likers';
import { safeAuthEntry } from '~/server/utils/auth-entry-errors';
import { defineV2Handler } from '~/server/utils/v2';

export default defineV2Handler(safeAuthEntry(v2PostLikesUsers));
