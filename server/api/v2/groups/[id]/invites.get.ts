// GET /api/v2/groups/:id/invites 查询群组邀请链接列表接口：
// 经 `defineV2Handler` 托管 Oracle 连接与响应封装，
// 委托 `v2GroupInvites` 校验群管理权限后返回该群组的有效邀请记录。

import { v2GroupInvites } from '~/server/services/v2/groups';
import { defineV2Handler } from '~/server/utils/v2';

export default defineV2Handler(v2GroupInvites);
