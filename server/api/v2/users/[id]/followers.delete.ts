// DELETE /api/v2/users/:id/followers 路由入口：当前登录用户取消关注目标用户 `:id`。
// 经 `defineV2Handler` 与 `safeAuthEntry` 包装，传入 `remove = true` 委托 `v2WriteFollow` 在升序双用户行锁事务内幂等解除关注。
import { v2WriteFollow } from '~/server/services/v2/user-visibility';
import { safeAuthEntry } from '~/server/utils/auth-entry-errors';
import { defineV2Handler } from '~/server/utils/v2';

export default defineV2Handler(safeAuthEntry((event, connection) =>
  v2WriteFollow(event, connection, true)
));
