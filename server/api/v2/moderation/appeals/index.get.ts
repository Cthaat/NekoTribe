// GET /api/v2/moderation/appeals
// 审核员分页查询申诉列表（支持查询参数 `status` 按状态过滤，默认返回全部）。
// 经 `defineV2Handler` 托管数据库连接并由 `safeAuthEntry` 清洗非白名单异常，委托 `v2ListModerationAppeals` 禁用缓存并校验审核权限后查询。
import { v2ListModerationAppeals } from '~/server/services/v2/moderation-appeals';
import { safeAuthEntry } from '~/server/utils/auth-entry-errors';
import { defineV2Handler } from '~/server/utils/v2';

export default defineV2Handler(safeAuthEntry(v2ListModerationAppeals));
