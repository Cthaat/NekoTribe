// POST /api/v2/moderation/content/:post_id/actions
// 审核员对单条帖子执行审核处置动作并返回更新后的完整审核队列视图项。
// 经 `defineV2Handler` 托管数据库连接并由 `safeAuthEntry` 清洗非白名单异常，委托 `v2ModeratePost` 校验审核权限、领取归属及执行原子写事务。
import { v2ModeratePost } from '~/server/services/v2/moderation-post-actions';
import { safeAuthEntry } from '~/server/utils/auth-entry-errors';
import { defineV2Handler } from '~/server/utils/v2';

export default defineV2Handler(safeAuthEntry(v2ModeratePost));
