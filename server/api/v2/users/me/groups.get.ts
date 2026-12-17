// GET /api/v2/users/me/groups 路由入口：查询当前登录用户已加入的群组列表。
// 经 `defineV2Handler` 托管连接，在进入 `v2MyGroups` 前显式设置 `private, no-store` 防止私有群成员列表被缓存。
import { setResponseHeader } from 'h3';
import { v2MyGroups } from '~/server/services/v2/groups';
import { defineV2Handler } from '~/server/utils/v2';

export default defineV2Handler((event, connection) => {
  // 个人所属群组列表属于用户私密视图，禁止中间层及浏览器缓存
  setResponseHeader(event, 'Cache-Control', 'private, no-store');
  return v2MyGroups(event, connection);
});
