// GET /api/v2/users/me/mutes 路由入口：分页查询当前登录用户的静音列表（附带每条记录的 `expires_at` 过期时间）。
// 经 `defineV2Handler` 与 `safeAuthEntry` 包装，以 `'mutes'` 模式委托 `v2VisibilityList` 查询并禁缓存。
import { v2VisibilityList } from '~/server/services/v2/user-visibility';
import { defineV2Handler } from '~/server/utils/v2';
import { safeAuthEntry } from '~/server/utils/auth-entry-errors';

export default defineV2Handler(safeAuthEntry((event, connection) =>
  v2VisibilityList(event, connection, 'mutes')
));
