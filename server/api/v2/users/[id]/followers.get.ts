// GET /api/v2/users/:id/followers 路由入口：分页查询目标用户 `:id` 的粉丝列表。
// 经 `defineV2Handler` 与 `safeAuthEntry` 包装，以 `'followers'` 模式委托 `v2VisibilityList` 按当前查看者权限过滤并禁缓存。
import { v2VisibilityList } from '~/server/services/v2/user-visibility';
import { safeAuthEntry } from '~/server/utils/auth-entry-errors';
import { defineV2Handler } from '~/server/utils/v2';

export default defineV2Handler(safeAuthEntry((event, connection) =>
  v2VisibilityList(event, connection, 'followers')
));
