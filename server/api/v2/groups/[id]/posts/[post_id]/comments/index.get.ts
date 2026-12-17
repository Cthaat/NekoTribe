// GET /api/v2/groups/:id/posts/:post_id/comments
// 分页查询指定群组帖子下的评论列表（支持 `comment_id` 精确定位及 `newest` / `oldest` / `popular` 排序）。
// 通过 `defineV2Handler` 托管数据库连接，由 `v2GroupComments` 禁用缓存、校验登录态与群组可见性后返回结果。
import { v2GroupComments } from '~/server/services/v2/groups';
import { defineV2Handler } from '~/server/utils/v2';

export default defineV2Handler(v2GroupComments);
