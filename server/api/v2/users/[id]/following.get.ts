// GET /api/v2/users/:id/following 路由入口：分页查询目标用户 `:id` 正在关注的用户列表。
// 经 `defineV2Handler` 与 `safeAuthEntry` 包装，以 `'following'` 模式委托 `v2VisibilityList` 执行鉴权、关系过滤与禁缓存响应。
import { v2VisibilityList } from '~/server/services/v2/user-visibility';
import { safeAuthEntry } from '~/server/utils/auth-entry-errors';
import { defineV2Handler } from '~/server/utils/v2';

export default defineV2Handler(safeAuthEntry((event, connection) =>
  v2VisibilityList(event, connection, 'following')
));
