// GET /api/v2/tags/:name/analytics 路由入口：聚合查询指定话题标签在当前查看者可见范围内的统计概览。
// 经 `defineV2Handler` 与 `safeAuthEntry` 包装，禁缓存并对 URL 解码后的 `name` 做非空校验后委托 `v2TagAnalytics`。
import { v2TagAnalytics } from '~/server/services/v2/posts';
import { getRouterParam, setResponseHeader } from 'h3';
import { defineV2Handler, v2BadRequest } from '~/server/utils/v2';
import { safeAuthEntry } from '~/server/utils/auth-entry-errors';

export default defineV2Handler(safeAuthEntry((event, connection) => {
  // 统计口径按当前登录用户可见帖子动态过滤，禁止公共或代理缓存
  setResponseHeader(event, 'Cache-Control', 'private, no-store');
  // 解码路径中的 URL 编码标签名（如中文话题），缺失时直接返回 400
  const name = getRouterParam(event, 'name', { decode: true });
  if (!name) v2BadRequest('name 参数错误');
  return v2TagAnalytics(event, connection, name);
}));
