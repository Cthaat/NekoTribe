// PATCH /api/v2/users/me/account-statements/:id 路由入口：更新当前用户单条账号处置声明的状态（如确认/已读）。
// 经 `defineV2Handler` 与 `safeAuthEntry` 包装，委托 `v2PatchAccountStatement` 校验路径 `id`、本人归属及合法动作并在事务内落库。
import { v2PatchAccountStatement } from '~/server/services/v2/account-statements';
import { safeAuthEntry } from '~/server/utils/auth-entry-errors';
import { defineV2Handler } from '~/server/utils/v2';

export default defineV2Handler(safeAuthEntry(v2PatchAccountStatement));
