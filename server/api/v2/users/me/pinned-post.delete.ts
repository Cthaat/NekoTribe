// DELETE /api/v2/users/me/pinned-post 路由入口：取消当前登录用户主页上的置顶帖。
// 通过 `defineV2Handler` 托管连接，以 `'clear'` 动作委托 `v2ProfilePin` 在事务内移除置顶并禁缓存。
import { v2ProfilePin } from '~/server/services/v2/profile-pinned-post';
import { defineV2Handler } from '~/server/utils/v2';

export default defineV2Handler((event, connection) => v2ProfilePin(event, connection, 'clear'));
