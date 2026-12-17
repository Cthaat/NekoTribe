// PUT /api/v2/groups/:id/posts/:post_id/pin-status
// 设置或取消指定群组帖子的置顶状态。
// 通过 `defineV2Handler` 托管数据库连接，由 `v2SetGroupPostPin` 校验 moderator 及以上管理权限并在更新前后复验作者可见性。
import { v2SetGroupPostPin } from '~/server/services/v2/groups';
import { defineV2Handler } from '~/server/utils/v2';

export default defineV2Handler(v2SetGroupPostPin);
