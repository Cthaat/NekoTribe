// GET /api/v2/users/me/group-invites 路由入口：查询当前登录用户收到的待处理群组邀请列表。
// 经 `defineV2Handler` 托管连接后直接委托 `v2MyGroupInvites`（服务内自带 `private, no-store` 与登录态校验）。
import { v2MyGroupInvites } from '~/server/services/v2/groups';
import { defineV2Handler } from '~/server/utils/v2';

export default defineV2Handler(v2MyGroupInvites);
