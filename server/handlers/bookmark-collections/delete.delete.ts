// 用户收藏夹删除路由处理器（DELETE /api/v2/users/me/bookmark-collections/:id）。
// 职责：经 `defineV2Handler` 托管数据库连接与 `safeAuthEntry` 异常脱敏后，
// 通过 `v2SafeRouterId` 校验路径参数 `:id` 为合法正安全整数并委托 `v2DeleteBookmarkCollection` 删除收藏夹（保留主收藏）。
import { v2DeleteBookmarkCollection } from '~/server/services/v2/bookmark-collections';
import { safeAuthEntry } from '~/server/utils/auth-entry-errors';
import { defineV2Handler } from '~/server/utils/v2';
import { v2SafeRouterId } from '~/server/utils/router-id';

export default defineV2Handler(safeAuthEntry((event, connection) =>
  v2DeleteBookmarkCollection(event, connection, v2SafeRouterId(event, 'id'))
));
