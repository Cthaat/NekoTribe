// DELETE /api/v2/groups/:id/members/:user_id/mute-status 解除群组成员禁言接口：
// 经 `defineV2Handler` 托管 Oracle 连接，
// 委托 `v2UnmuteMember` 校验群管理权限层级后撤销目标成员的禁言状态并写入审计日志。

import { v2UnmuteMember } from '~/server/services/v2/groups';
import { defineV2Handler } from '~/server/utils/v2';

export default defineV2Handler(v2UnmuteMember);
