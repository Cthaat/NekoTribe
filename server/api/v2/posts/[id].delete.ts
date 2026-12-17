// DELETE /api/v2/posts/:id
// 软删除当前登录用户发布的指定帖子（校验作者归属后幂等置 `is_deleted = 1`）。
// 经 `defineV2Handler` 与 `safeAuthEntry` 托管连接并清洗异常，禁止响应缓存并通过 `v2SafeRouterId` 严格校验 `id` 后委托 `v2DeletePost`。
import { v2DeletePost } from '~/server/services/v2/posts';
import { defineV2Handler } from '~/server/utils/v2';
import { v2SafeRouterId } from '~/server/utils/router-id';
import { safeAuthEntry } from '~/server/utils/auth-entry-errors';
import { setResponseHeader } from 'h3';

export default defineV2Handler(safeAuthEntry(async (event, connection) => {
  // 删帖写操作响应禁止缓存
  setResponseHeader(event, 'Cache-Control', 'private, no-store');
  return await v2DeletePost(event, connection, v2SafeRouterId(event, 'id'));
}));
