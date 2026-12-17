// POST /api/v2/users/me/blocks/:target_id 路由入口：将目标用户 `:target_id` 加入当前用户的屏蔽列表。
// 经 `defineV2Handler` 与 `safeAuthEntry` 包装，传入 `('blocks', remove = false)` 委托 `v2VisibilityWrite` 在升序双锁事务内写入屏蔽并双向解除关注。
import { v2VisibilityWrite } from '~/server/services/v2/user-visibility';
import { defineV2Handler } from '~/server/utils/v2';
import { safeAuthEntry } from '~/server/utils/auth-entry-errors';

export default defineV2Handler(safeAuthEntry((event, connection) =>
  v2VisibilityWrite(event, connection, 'blocks', false)
));
