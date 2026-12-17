// GET /api/v2/groups/:id/posts
// 分页查询指定群组下的帖子列表（支持按 `type` 筛选 `all` / `pinned` / `announcement`）。
// 通过 `defineV2Handler` 托管数据库连接，由 `v2GroupPosts` 禁用缓存、校验登录态与群组访问权限后执行分页查询。
import { v2GroupPosts } from '~/server/services/v2/groups';
import { defineV2Handler } from '~/server/utils/v2';

export default defineV2Handler(v2GroupPosts);
