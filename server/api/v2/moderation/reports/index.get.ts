// GET /api/v2/moderation/reports
// 审核员分页查询举报队列（支持按处理状态、举报原因与目标类型筛选，并并发补全关联主体信息）。
// 经 `defineV2Handler` 托管数据库连接并由 `safeAuthEntry` 清洗非白名单异常，委托 `v2ListModerationReports` 禁用缓存并校验审核权限。
import { safeAuthEntry } from '~/server/utils/auth-entry-errors';
import { v2ListModerationReports } from '~/server/services/v2/moderation-reports';
import { defineV2Handler } from '~/server/utils/v2';

export default defineV2Handler(safeAuthEntry(v2ListModerationReports));
