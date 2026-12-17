// GET /api/v2/feed/groups 首页群组动态流接口：
// 经 `defineV2Handler` 托管 Oracle 连接、请求日志与 API 响应缓存，
// 委托 `v2HomeGroupActivity` 按当前登录态（或游客态）聚合可见群组的最新动态。

import { v2HomeGroupActivity } from '~/server/services/v2/groups';
import { defineV2Handler } from '~/server/utils/v2';

export default defineV2Handler(v2HomeGroupActivity);
