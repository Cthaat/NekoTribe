// GET /api/v2/users/recommendations 路由入口：获取面向当前登录用户的推荐关注用户列表（`limit` 上限 50）。
// 经 `defineV2Handler` 托管连接后直接委托 `v2RecommendedUsers` 完成登录态校验、禁缓存与推荐查询。
import { v2RecommendedUsers } from '~/server/services/v2/users';
import { defineV2Handler } from '~/server/utils/v2';

export default defineV2Handler(v2RecommendedUsers);
