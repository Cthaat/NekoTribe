// GET /api/v2/users/:id/analytics 路由入口：查询指定用户的内容汇总统计数据（总帖数、周/月发帖、获赞与互动分）。
// 经 `defineV2Handler` 与 `safeAuthEntry` 包装，直接委托 `v2GetUserAnalytics` 完成鉴权、禁缓存与 SQL 侧可见性过滤。
import { v2GetUserAnalytics } from '~/server/services/v2/content-analytics';
import { safeAuthEntry } from '~/server/utils/auth-entry-errors';
import { defineV2Handler } from '~/server/utils/v2';

export default defineV2Handler(safeAuthEntry(v2GetUserAnalytics));
