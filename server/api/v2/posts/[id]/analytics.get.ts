// GET /api/v2/posts/:id/analytics
// 获取指定帖子的浏览、点赞等曝光与互动统计（仅限帖子作者本人访问，非作者返回 422）。
// 经 `defineV2Handler` 托管数据库连接并由 `safeAuthEntry` 清洗非白名单异常，委托 `v2PostAnalytics` 完成鉴权、所有权核验与统计查询。
import { v2PostAnalytics } from '~/server/services/v2/content-analytics';
import { safeAuthEntry } from '~/server/utils/auth-entry-errors';
import { defineV2Handler } from '~/server/utils/v2';

export default defineV2Handler(safeAuthEntry(v2PostAnalytics));
