// GET /api/v2/users/me/account-statements 路由入口：分页查询当前登录用户的账号处置声明列表（支持按 `status`/`type` 筛选）。
// 经 `defineV2Handler` 与 `safeAuthEntry` 包装，委托 `v2ListAccountStatements` 执行本人隔离查询与禁缓存响应。
import { v2ListAccountStatements } from '~/server/services/v2/account-statements';
import { safeAuthEntry } from '~/server/utils/auth-entry-errors';
import { defineV2Handler } from '~/server/utils/v2';

export default defineV2Handler(safeAuthEntry(v2ListAccountStatements));
