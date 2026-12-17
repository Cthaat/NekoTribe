// DELETE /api/v2/comments/:id 删除评论接口：
// 经 `defineV2Handler` 托管连接与 `safeAuthEntry` 白名单错误清洗，禁止响应缓存，
// 使用 `v2SafeRouterId` 严格解析正整数评论 ID 后委托 `v2DeleteComment` 校验作者/审核权限并执行删除。

import { v2DeleteComment } from '~/server/services/v2/posts';
import { defineV2Handler } from '~/server/utils/v2';
import { v2SafeRouterId } from '~/server/utils/router-id';
import { safeAuthEntry } from '~/server/utils/auth-entry-errors';
import { setResponseHeader } from 'h3';

export default defineV2Handler(safeAuthEntry(async (event, connection) => {
  setResponseHeader(event, 'Cache-Control', 'private, no-store');
  return await v2DeleteComment(event, connection, v2SafeRouterId(event, 'id'));
}));
