// 用户收藏夹局部更新路由处理器（PATCH /api/v2/users/me/bookmark-collections/:id）。
// 职责：通过 `defineV2Handler` 托管数据库连接与 `safeAuthEntry` 异常脱敏，
// 使用 `v2SafeRouterId` 校验路径参数 `:id` 后委托 `v2UpdateBookmarkCollection` 校验所有权并更新名称、描述、图标或排序。
import { v2UpdateBookmarkCollection } from '~/server/services/v2/bookmark-collections';
import { safeAuthEntry } from '~/server/utils/auth-entry-errors';
import { defineV2Handler } from '~/server/utils/v2';
import { v2SafeRouterId } from '~/server/utils/router-id';

export default defineV2Handler(safeAuthEntry((event, connection) =>
  v2UpdateBookmarkCollection(event, connection, v2SafeRouterId(event, 'id'))
));
