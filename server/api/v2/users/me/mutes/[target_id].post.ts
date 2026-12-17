// POST /api/v2/users/me/mutes/:target_id 路由入口：静音目标用户 `:target_id`（请求体可选传带时区的 `expires_at` 截止时间）。
// 经 `defineV2Handler` 与 `safeAuthEntry` 包装，传入 `('mutes', remove = false)` 委托 `v2VisibilityWrite` 在事务内落库。
import { v2VisibilityWrite } from '~/server/services/v2/user-visibility';
import { defineV2Handler } from '~/server/utils/v2';
import { safeAuthEntry } from '~/server/utils/auth-entry-errors';

export default defineV2Handler(safeAuthEntry((event, connection) =>
  v2VisibilityWrite(event, connection, 'mutes', false)
));
