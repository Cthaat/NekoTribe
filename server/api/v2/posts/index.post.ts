// POST /api/v2/posts 路由入口：发布新帖子（支持正文、媒体、标签、提及、投票与引用关系）。
// 经 `defineV2Handler` 与 `safeAuthEntry` 托管连接及错误白名单，禁缓存后委托 `v2CreatePost` 处理。
import { v2CreatePost } from '~/server/services/v2/posts';
import { defineV2Handler } from '~/server/utils/v2';
import { safeAuthEntry } from '~/server/utils/auth-entry-errors';
import { setResponseHeader } from 'h3';

export default defineV2Handler(safeAuthEntry(async (event, connection) => {
  // 发帖响应包含用户私有发布结果，强制关闭缓存
  setResponseHeader(event, 'Cache-Control', 'private, no-store');
  return await v2CreatePost(event, connection);
}));
