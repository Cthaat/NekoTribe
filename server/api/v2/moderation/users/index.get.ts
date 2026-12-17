// GET /api/v2/moderation/users
// 审核员分页查询用户审核队列（支持按状态、关键词与排序规则筛选）。
// 经 `defineV2Handler` 托管数据库连接并由 `safeAuthEntry` 清洗非白名单异常，委托 `v2ListModerationUsers` 禁用缓存、校验审核权限与 Schema 后返回分页列表。
import { v2ListModerationUsers } from '~/server/services/v2/moderation';
import { safeAuthEntry } from '~/server/utils/auth-entry-errors';
import { defineV2Handler } from '~/server/utils/v2';

export default defineV2Handler(safeAuthEntry(v2ListModerationUsers));
