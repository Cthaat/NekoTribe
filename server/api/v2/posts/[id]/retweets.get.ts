// GET /api/v2/posts/:id/retweets 路由入口：分页查询指定帖子的转发/引用帖列表。
// 经 `defineV2Handler` 与 `safeAuthEntry` 托管连接与错误清洗，校验路径 `id` 后
// 以 `mode: 'retweets'` 委托 `v2ListPosts` 拉取可见范围内的转发记录。
import { v2ListPosts } from '~/server/services/v2/posts';
import {
  defineV2Handler
} from '~/server/utils/v2';
import { v2SafeRouterId } from '~/server/utils/router-id';
import { safeAuthEntry } from '~/server/utils/auth-entry-errors';

export default defineV2Handler(safeAuthEntry((event, connection) =>
  v2ListPosts(event, connection, {
    mode: 'retweets',
    post_id: v2SafeRouterId(event, 'id')
  })
));
