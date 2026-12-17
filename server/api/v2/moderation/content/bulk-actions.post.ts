// POST /api/v2/moderation/content/bulk-actions
// 审核员对请求体 `post_ids` 指定的一批帖子原子执行同一审核动作，并返回去重后的实际处理数量 `processed_count`。
// 经 `defineV2Handler` 托管数据库连接并由 `safeAuthEntry` 清洗非白名单异常，委托 `v2BulkModeratePosts` 执行批量审核事务。
import { v2BulkModeratePosts } from '~/server/services/v2/moderation-post-actions';
import { safeAuthEntry } from '~/server/utils/auth-entry-errors';
import { defineV2Handler } from '~/server/utils/v2';

export default defineV2Handler(safeAuthEntry(v2BulkModeratePosts));
