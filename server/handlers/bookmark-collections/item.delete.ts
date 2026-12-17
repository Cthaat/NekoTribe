// 收藏夹移除帖子映射路由处理器（DELETE /api/v2/posts/:id/bookmark-collections/:collection_id）。
// 职责：经 `defineV2Handler` 托管数据库连接与 `safeAuthEntry` 白名单异常清洗后，
// 校验帖子 ID 与收藏夹 ID 为合法正安全整数，并以 `add = false` 调用 `v2WriteBookmarkCollectionItem` 仅移出收藏夹（保留主收藏）。
import { v2WriteBookmarkCollectionItem } from '~/server/services/v2/bookmark-collection-items';
import { safeAuthEntry } from '~/server/utils/auth-entry-errors';
import { v2SafeRouterId } from '~/server/utils/router-id';
import { defineV2Handler } from '~/server/utils/v2';

export default defineV2Handler(safeAuthEntry((event,connection)=>
  v2WriteBookmarkCollectionItem(event,connection,v2SafeRouterId(event,'id'),v2SafeRouterId(event,'collection_id'),false)
));
