// GET /api/v2/moderation/stats
// 审核员获取审核工作台核心聚合统计数据（待审/通过/驳回/标记计数、今日处理量、均耗、未结举报及申诉通过率）。
// 经 `defineV2Handler` 托管数据库连接并由 `safeAuthEntry` 清洗非白名单异常，委托 `v2GetModerationStats` 校验审核权限后聚合查询。
import { safeAuthEntry } from '~/server/utils/auth-entry-errors';
import { v2GetModerationStats } from '~/server/services/v2/moderation-dashboard';
import { defineV2Handler } from '~/server/utils/v2';

export default defineV2Handler(safeAuthEntry(v2GetModerationStats));
