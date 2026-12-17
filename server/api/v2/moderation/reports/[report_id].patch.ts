// PATCH /api/v2/moderation/reports/:report_id
// 审核员更新指定举报记录的处理状态（在行锁下将 `resolved` / `dismissed` 记为完结终态，无状态变更时幂等跳过 UPDATE）。
// 经 `defineV2Handler` 托管数据库连接并由 `safeAuthEntry` 清洗非白名单异常，委托 `v2PatchModerationReport` 校验审核权限与规范正整数 `report_id`。
import { v2PatchModerationReport } from '~/server/services/v2/moderation-reports';
import { safeAuthEntry } from '~/server/utils/auth-entry-errors';
import { defineV2Handler } from '~/server/utils/v2';

export default defineV2Handler(safeAuthEntry(v2PatchModerationReport));
