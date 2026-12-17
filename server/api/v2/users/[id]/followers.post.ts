// POST /api/v2/users/:id/followers 路由入口：当前登录用户关注目标用户 `:id`。
// 经 `defineV2Handler` 与 `safeAuthEntry` 包装，传入 `remove = false` 委托 `v2WriteFollow` 校验非自关/无双向拉黑后写入关注并尽力发送通知。
import { v2WriteFollow } from '~/server/services/v2/user-visibility';
import { safeAuthEntry } from '~/server/utils/auth-entry-errors';
import { defineV2Handler } from '~/server/utils/v2';

export default defineV2Handler(safeAuthEntry((event, connection) =>
  v2WriteFollow(event, connection, false)
));
