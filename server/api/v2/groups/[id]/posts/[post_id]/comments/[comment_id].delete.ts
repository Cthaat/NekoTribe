// DELETE /api/v2/groups/:id/posts/:post_id/comments/:comment_id
// 软删除群组帖子下的指定评论。
// 通过 `defineV2Handler` 托管数据库连接，由 `v2DeleteGroupComment` 禁用缓存并仅放行评论作者或群组 moderator 及以上管理层删除。
import { v2DeleteGroupComment } from '~/server/services/v2/groups';
import { defineV2Handler } from '~/server/utils/v2';

export default defineV2Handler(v2DeleteGroupComment);
