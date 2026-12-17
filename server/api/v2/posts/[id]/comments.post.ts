// POST /api/v2/posts/:id/comments 路由入口：在指定帖子下发表评论或回复。
// 经 `defineV2Handler` 托管连接与日志、`safeAuthEntry` 清洗异常，用 `v2SafeRouterId` 严格校验帖子 ID，
// 并显式禁缓存后委托 `v2CreateComment` 完成鉴权、可见性检查与评论落库。
import { v2CreateComment } from '~/server/services/v2/posts';
import { defineV2Handler } from '~/server/utils/v2';
import { v2SafeRouterId } from '~/server/utils/router-id';
import { safeAuthEntry } from '~/server/utils/auth-entry-errors';
import { setResponseHeader } from 'h3';

export default defineV2Handler(safeAuthEntry(async (event, connection) => {
  // 写接口响应携带新建评论数据，禁止任何中间层或浏览器缓存
  setResponseHeader(event, 'Cache-Control', 'private, no-store');
  return await v2CreateComment(event, connection, v2SafeRouterId(event, 'id'));
}));
