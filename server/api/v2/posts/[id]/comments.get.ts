// GET /api/v2/posts/:id/comments
// 分页查询指定帖子的可见评论列表（支持查询参数 `comment_id` 精确定位单条评论，否则按 `newest` / `oldest` / `popular` 排序并过滤双向拉黑用户）。
// 经 `defineV2Handler` 与 `safeAuthEntry` 托管连接并清洗异常，强制禁用缓存并通过 `v2SafeRouterId` 严格校验 `id` 后委托 `v2ListComments`。
import { v2ListComments } from '~/server/services/v2/posts';
import { defineV2Handler } from '~/server/utils/v2';
import { v2SafeRouterId } from '~/server/utils/router-id';
import { safeAuthEntry } from '~/server/utils/auth-entry-errors';
import { setResponseHeader } from 'h3';

export default defineV2Handler(safeAuthEntry(async (event, connection) => {
  // 评论列表按当前用户拉黑关系与点赞态动态过滤，禁止共享或本地缓存
  setResponseHeader(event, 'Cache-Control', 'private, no-store');
  return await v2ListComments(event, connection, v2SafeRouterId(event, 'id'));
}));
