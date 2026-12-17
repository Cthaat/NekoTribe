// GET /api/v2/posts/:id/poll 路由入口：读取指定普通帖关联的投票详情与当前查看者的已选状态。
// 通过 `defineV2Handler` 托管连接，以 `'post'` 模式委托 `v2ReadPostPoll`（支持可选登录态、校验 schema 与可见性并禁缓存）。
import { v2ReadPostPoll } from '~/server/services/v2/post-poll-http';
import { defineV2Handler } from '~/server/utils/v2';

export default defineV2Handler((event, connection) => v2ReadPostPoll(event, connection, 'post'));
