// DELETE /api/v2/users/me/mutes/:target_id 路由入口：解除当前用户对目标用户 `:target_id` 的静音设置。
// 经 `defineV2Handler` 与 `safeAuthEntry` 包装，传入 `('mutes', remove = true)` 委托 `v2VisibilityWrite` 幂等删除静音记录。
import { v2VisibilityWrite } from '~/server/services/v2/user-visibility';
import { defineV2Handler } from '~/server/utils/v2';
import { safeAuthEntry } from '~/server/utils/auth-entry-errors';

export default defineV2Handler(safeAuthEntry((event, connection) =>
  v2VisibilityWrite(event, connection, 'mutes', true)
));
