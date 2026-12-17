// GET /api/v2/groups/:id/posts/:post_id
// 获取指定群组单条帖子详情（含可见性与点赞/投票等关联字段）。
// 通过 `defineV2Handler` 托管数据库连接，由 `v2GetGroupPost` 禁用缓存、校验登录态与路径参数（`id` / `post_id`）后查询返回。
import { v2GetGroupPost } from '~/server/services/v2/groups';
import { defineV2Handler } from '~/server/utils/v2';

export default defineV2Handler(v2GetGroupPost);
