// GET /api/v2/groups/:id/posts/:post_id/poll
// 读取指定群组帖子的投票配置、各选项票数及当前登录用户的已选状态。
// 通过 `defineV2Handler` 托管数据库连接，并以作用域 `'group'` 委托 `v2ReadPostPoll` 完成登录鉴权、参数校验、可见性检查与禁止缓存设置。
import { v2ReadPostPoll } from '~/server/services/v2/post-poll-http';
import { defineV2Handler } from '~/server/utils/v2';

export default defineV2Handler((event, connection) => v2ReadPostPoll(event, connection, 'group'));
