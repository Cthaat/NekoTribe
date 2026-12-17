// POST /api/v2/users/me/account-statements/:id/appeals 路由入口：针对本人名下的账号处置声明提交申诉。
// 经 `defineV2Handler` 与 `safeAuthEntry` 包装，委托 `v2CreateStatementAppeal` 校验归属、防重复待处理申诉（409）并入库。
import { v2CreateStatementAppeal } from '~/server/services/v2/account-statements';
import { safeAuthEntry } from '~/server/utils/auth-entry-errors';
import { defineV2Handler } from '~/server/utils/v2';

export default defineV2Handler(safeAuthEntry(v2CreateStatementAppeal));
