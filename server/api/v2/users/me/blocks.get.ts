// GET /api/v2/users/me/blocks 路由入口：分页查询当前登录用户的屏蔽（拉黑）列表。
// 经 `defineV2Handler` 与 `safeAuthEntry` 包装，以 `'blocks'` 模式委托 `v2VisibilityList` 查询本人屏蔽记录并禁缓存。
import { v2VisibilityList } from '~/server/services/v2/user-visibility';
import { defineV2Handler } from '~/server/utils/v2';
import { safeAuthEntry } from '~/server/utils/auth-entry-errors';

export default defineV2Handler(safeAuthEntry((event, connection) =>
  v2VisibilityList(event, connection, 'blocks')
));
