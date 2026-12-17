// GET /api/v2/moderation/content
// 审核员分页查询内容审核队列（支持按状态、优先级、原因、时间范围与关键词筛选，并按需附加情感分析信号）。
// 经 `defineV2Handler` 托管数据库连接并由 `safeAuthEntry` 清洗非白名单异常，委托 `v2ListModerationContent` 禁用缓存并校验审核权限。
import { v2ListModerationContent } from '~/server/services/v2/moderation';
import { safeAuthEntry } from '~/server/utils/auth-entry-errors';
import { defineV2Handler } from '~/server/utils/v2';

export default defineV2Handler(safeAuthEntry(v2ListModerationContent));
