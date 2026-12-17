// POST /api/v2/groups/:id/posts/:post_id/comments
// 在指定群组帖子下发表新评论或回复。
// 通过 `defineV2Handler` 托管数据库连接，由 `v2CreateGroupComment` 在群组写锁事务内校验成员权限、父评论一致性与禁言策略，提交后异步派发通知。
import { v2CreateGroupComment } from '~/server/services/v2/groups';
import { defineV2Handler } from '~/server/utils/v2';

export default defineV2Handler(v2CreateGroupComment);
