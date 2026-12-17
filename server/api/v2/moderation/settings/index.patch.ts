// PATCH /api/v2/moderation/settings
// 审核员原子批量更新审核策略配置（请求体 `settings`；空变更直接返回现状，避免无效写事务）。
// 经 `defineV2Handler` 托管数据库连接并由 `safeAuthEntry` 清洗非白名单异常，委托 `v2PatchModerationSettings` 校验审核权限并提交变更。
import { safeAuthEntry } from '~/server/utils/auth-entry-errors';
import { v2PatchModerationSettings } from '~/server/services/v2/moderation-dashboard';
import { defineV2Handler } from '~/server/utils/v2';

export default defineV2Handler(safeAuthEntry(v2PatchModerationSettings));
