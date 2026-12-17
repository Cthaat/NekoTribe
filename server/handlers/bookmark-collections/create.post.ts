// 用户收藏夹创建路由处理器（POST /api/v2/users/me/bookmark-collections）。
// 职责：通过 `defineV2Handler` 管理 Oracle 连接生命周期，并经 `safeAuthEntry` 白名单清洗异常，
// 委托 `v2CreateBookmarkCollection` 执行鉴权、Schema 就绪校验、写开关检查及配额/重名约束后创建收藏夹。
import { v2CreateBookmarkCollection } from '~/server/services/v2/bookmark-collections';
import { safeAuthEntry } from '~/server/utils/auth-entry-errors';
import { defineV2Handler } from '~/server/utils/v2';

export default defineV2Handler(safeAuthEntry((event, connection) =>
  v2CreateBookmarkCollection(event, connection)
));
