// GET /api/v2/users/:id/pinned-post 路由入口：读取指定用户主页的当前置顶帖（若无或不可见则返回 `{ post: null }`）。
// 通过 `defineV2Handler` 托管连接，以 `'read'` 动作委托 `v2ProfilePin` 校验登录态、feature schema 与帖子查看权限。
import { v2ProfilePin } from '~/server/services/v2/profile-pinned-post';
import { defineV2Handler } from '~/server/utils/v2';

export default defineV2Handler((event, connection) => v2ProfilePin(event, connection, 'read'));
