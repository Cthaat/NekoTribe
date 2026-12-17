// POST /api/v2/groups/:id/posts
// 在指定群组内发布新帖子（支持附件绑定、可选投票与 Markdown 渲染）。
// 通过 `defineV2Handler` 托管数据库连接，由 `v2CreateGroupPost` 在单事务内校验权限并原子落库，提交后异步派发群成员通知。
import { v2CreateGroupPost } from '~/server/services/v2/groups';
import { defineV2Handler } from '~/server/utils/v2';

export default defineV2Handler(v2CreateGroupPost);
