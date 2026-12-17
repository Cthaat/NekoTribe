// GET /api/v2/groups
// 分页查询群组列表，支持按关键词 `q`、隐私级别 `privacy` 与分类 `category` 筛选。
// 路由层强制设置 `Cache-Control: private, no-store` 防止用户成员态响应被共享缓存，由 `v2ListGroups` 完成鉴权与查询。
import { setResponseHeader } from 'h3';
import { v2ListGroups } from '~/server/services/v2/groups';
import { defineV2Handler } from '~/server/utils/v2';

export default defineV2Handler((event, connection) => {
  setResponseHeader(event, 'Cache-Control', 'private, no-store');
  return v2ListGroups(event, connection);
});
