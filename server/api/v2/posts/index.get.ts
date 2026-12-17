// GET /api/v2/posts 路由入口：按查询参数拉取主信息流或搜索/筛选后的帖子分页列表。
// 经 `defineV2Handler`（含响应缓存与连接托管）及 `safeAuthEntry` 清洗错误后，直接委托 `v2ListPosts`。
import { v2ListPosts } from '~/server/services/v2/posts';
import { defineV2Handler } from '~/server/utils/v2';
import { safeAuthEntry } from '~/server/utils/auth-entry-errors';

export default defineV2Handler(safeAuthEntry(v2ListPosts));
