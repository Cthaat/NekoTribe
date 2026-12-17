// DELETE /api/v2/comments/:id/likes 取消评论点赞接口：
// 经 `defineV2Handler` 与 `safeAuthEntry` 包装并禁止缓存，
// 严格解析正整数评论 ID 后以 `false`（取消点赞）委托 `v2LikeComment` 更新点赞关系与计数。

import { v2LikeComment } from '~/server/services/v2/posts';
import { defineV2Handler } from '~/server/utils/v2';
import { v2SafeRouterId } from '~/server/utils/router-id';
import { safeAuthEntry } from '~/server/utils/auth-entry-errors';
import { setResponseHeader } from 'h3';

export default defineV2Handler(safeAuthEntry(async (event, connection) => {
  setResponseHeader(event, 'Cache-Control', 'private, no-store');
  return await v2LikeComment(event, connection, v2SafeRouterId(event, 'id'), false);
}));
