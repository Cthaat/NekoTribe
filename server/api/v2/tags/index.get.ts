// GET /api/v2/tags 路由入口：按查询词 `q` 分页检索话题标签（默认不限制热门标记）。
// 经 `defineV2Handler` 与 `safeAuthEntry` 包装后，直接委托 `v2SearchTags`（`trendingOnly = false`）。
import { v2SearchTags } from '~/server/services/v2/posts';
import { defineV2Handler } from '~/server/utils/v2';
import { safeAuthEntry } from '~/server/utils/auth-entry-errors';

export default defineV2Handler(safeAuthEntry(v2SearchTags));
