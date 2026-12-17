// POST /api/v2/posts/:id/retweets 路由入口：转发或引用指定帖子。
// 经 `defineV2Handler` 与 `safeAuthEntry` 包装，显式禁止缓存并用 `v2SafeRouterId` 校验原帖 `id`，
// 委托 `v2CreateRetweet` 完成鉴权、可见性与发布策略校验及转发帖落库。
import { v2CreateRetweet } from '~/server/services/v2/posts';
import { defineV2Handler } from '~/server/utils/v2';
import { v2SafeRouterId } from '~/server/utils/router-id';
import { safeAuthEntry } from '~/server/utils/auth-entry-errors';
import { setResponseHeader } from 'h3';

export default defineV2Handler(safeAuthEntry(async (event, connection) => {
  // 写操作返回个人转发结果，禁用缓存避免泄露或脏读
  setResponseHeader(event, 'Cache-Control', 'private, no-store');
  return await v2CreateRetweet(event, connection, v2SafeRouterId(event, 'id'));
}));
