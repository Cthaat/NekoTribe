// PUT /api/v2/users/me/pinned-post 路由入口：将当前用户的指定帖子设为个人主页置顶帖。
// 通过 `defineV2Handler` 托管连接，以 `'set'` 动作委托 `v2ProfilePin` 校验请求体 `post_id` 与置顶资格后原子写入。
import { v2ProfilePin } from '~/server/services/v2/profile-pinned-post';
import { defineV2Handler } from '~/server/utils/v2';

export default defineV2Handler((event, connection) => v2ProfilePin(event, connection, 'set'));
