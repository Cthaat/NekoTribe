// POST /api/v2/groups/:id/invites 创建群组邀请链接接口：
// 经 `defineV2Handler` 托管 Oracle 连接，
// 委托 `v2CreateGroupInvite` 校验群管理权限与邀请参数（有效期/次数限制）并生成邀请码。

import { v2CreateGroupInvite } from '~/server/services/v2/groups';
import { defineV2Handler } from '~/server/utils/v2';

export default defineV2Handler(v2CreateGroupInvite);
