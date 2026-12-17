// GET /api/v2/users 路由入口：按关键词 `q`、认证筛选 `verified` 与排序方式分页搜索公开可见用户。
// 经 `defineV2Handler` 托管连接后直接委托 `v2SearchUsers` 完成鉴权、禁缓存与分页查询。
import { v2SearchUsers } from '~/server/services/v2/users';
import { defineV2Handler } from '~/server/utils/v2';

export default defineV2Handler(v2SearchUsers);
