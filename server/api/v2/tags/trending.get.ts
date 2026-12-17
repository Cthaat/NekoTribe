// GET /api/v2/tags/trending 路由入口：分页获取热门趋势话题标签列表。
// 经 `defineV2Handler` 与 `safeAuthEntry` 包装，传 `trendingOnly = true` 委托 `v2SearchTags` 仅筛选 `is_trending = 1` 的标签。
import { v2SearchTags } from '~/server/services/v2/posts';
import { defineV2Handler } from '~/server/utils/v2';
import { safeAuthEntry } from '~/server/utils/auth-entry-errors';

export default defineV2Handler(safeAuthEntry((event, connection) =>
  v2SearchTags(event, connection, true)
));
