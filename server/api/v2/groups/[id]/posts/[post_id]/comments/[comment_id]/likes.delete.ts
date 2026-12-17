// DELETE /api/v2/groups/:id/posts/:post_id/comments/:comment_id/likes
// 取消当前登录用户对指定群组评论的点赞。
// 通过 `defineV2Handler` 托管数据库连接，并传参 `liked = false` 委托 `v2LikeGroupComment` 在群组写锁事务内幂等移除点赞并回读最新计数。
import { v2LikeGroupComment } from '~/server/services/v2/groups';
import { defineV2Handler } from '~/server/utils/v2';

export default defineV2Handler((event, connection) =>
  v2LikeGroupComment(event, connection, false)
);
