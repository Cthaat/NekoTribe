// GET /api/v2/moderation/settings
// 审核员获取当前全量审核策略配置列表。
// 经 `defineV2Handler` 托管数据库连接并由 `safeAuthEntry` 清洗非白名单异常，委托 `v2GetModerationSettings` 校验审核权限后返回配置集合。
import { safeAuthEntry } from '~/server/utils/auth-entry-errors';
import { v2GetModerationSettings } from '~/server/services/v2/moderation-dashboard';
import { defineV2Handler } from '~/server/utils/v2';

export default defineV2Handler(safeAuthEntry(v2GetModerationSettings));
