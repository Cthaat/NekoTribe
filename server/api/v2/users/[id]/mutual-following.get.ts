// GET /api/v2/users/:id/mutual-following 路由入口：分页查询与目标用户 `:id` 互相关注的用户列表。
// 经 `defineV2Handler` 与 `safeAuthEntry` 包装，以 `'mutual-following'` 模式委托 `v2VisibilityList` 处理并禁缓存。
import { v2VisibilityList } from '~/server/services/v2/user-visibility';
import { safeAuthEntry } from '~/server/utils/auth-entry-errors';
import { defineV2Handler } from '~/server/utils/v2';

export default defineV2Handler(safeAuthEntry((event, connection) =>
  v2VisibilityList(event, connection, 'mutual-following')
));
