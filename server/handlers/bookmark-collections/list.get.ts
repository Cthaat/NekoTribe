// 用户收藏夹列表查询路由处理器（GET /api/v2/users/me/bookmark-collections）。
// 职责：通过 `defineV2Handler` 管理 Oracle 连接并在 `safeAuthEntry` 错误清洗边界内，
// 委托 `v2ListBookmarkCollections` 返回当前登录用户的自定义收藏夹列表及统计信息。
import { v2ListBookmarkCollections } from '~/server/services/v2/bookmark-collections';
import { safeAuthEntry } from '~/server/utils/auth-entry-errors';
import { defineV2Handler } from '~/server/utils/v2';

export default defineV2Handler(safeAuthEntry((event, connection) =>
  v2ListBookmarkCollections(event, connection)
));
