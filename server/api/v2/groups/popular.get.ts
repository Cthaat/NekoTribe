// GET /api/v2/groups/popular
// 按活跃度评分返回热门群组列表（支持查询参数 `limit`，默认 10、上限 50）。
// 路由层强制设置 `Cache-Control: private, no-store` 避免含个人入群状态的响应被共享缓存，委托 `v2PopularGroups` 完成鉴权与查询。
import { setResponseHeader } from 'h3';
import { v2PopularGroups } from '~/server/services/v2/groups';
import { defineV2Handler } from '~/server/utils/v2';

export default defineV2Handler((event, connection) => {
  setResponseHeader(event, 'Cache-Control', 'private, no-store');
  return v2PopularGroups(event, connection);
});
