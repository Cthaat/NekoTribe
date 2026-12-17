// GET /api/v2/users/:id/analytics/daily 路由入口：查询指定用户最近 N 天（钳制 7~90 天）的按日互动趋势统计。
// 经 `defineV2Handler` 与 `safeAuthEntry` 包装，委托 `v2GetUserDailyAnalytics` 执行严格本人校验（非本人返回 404）与禁缓存响应。
import { v2GetUserDailyAnalytics } from '~/server/services/v2/content-analytics';
import { safeAuthEntry } from '~/server/utils/auth-entry-errors';
import { defineV2Handler } from '~/server/utils/v2';

export default defineV2Handler(safeAuthEntry(v2GetUserDailyAnalytics));
