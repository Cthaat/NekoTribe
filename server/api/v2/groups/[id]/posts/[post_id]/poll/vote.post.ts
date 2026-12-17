// POST /api/v2/groups/:id/posts/:post_id/poll/vote
// 向指定群组帖子的投票提交选票（请求体仅允许去重整数数组 `option_ids`）。
// 通过 `defineV2Handler` 托管数据库连接，并以作用域 `'group'` 委托 `v2VotePostPoll` 在群组写锁事务内校验发言权限、防重复落票并回读统计。
import { v2VotePostPoll } from '~/server/services/v2/post-poll-http';
import { defineV2Handler } from '~/server/utils/v2';

export default defineV2Handler((event, connection) => v2VotePostPoll(event, connection, 'group'));
