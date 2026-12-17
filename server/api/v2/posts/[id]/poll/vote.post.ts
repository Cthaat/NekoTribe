// POST /api/v2/posts/:id/poll/vote 路由入口：为指定普通帖的投票提交选票。
// 通过 `defineV2Handler` 托管连接，以 `'post'` 模式委托 `v2VotePostPoll` 完成登录态检查、
// `option_ids` 请求体白名单校验、行锁防并发重复投票与最新票数回传。
import { v2VotePostPoll } from '~/server/services/v2/post-poll-http';
import { defineV2Handler } from '~/server/utils/v2';

export default defineV2Handler((event, connection) => v2VotePostPoll(event, connection, 'post'));
