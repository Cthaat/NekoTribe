// PUT /api/v2/groups/:id/members/:user_id/mute-status 禁言群组成员接口：
// 经 `defineV2Handler` 托管 Oracle 连接，
// 委托 `v2MuteMember` 校验群管理权限层级与禁言时长后更新成员禁言截止时间并写入审计日志。

import { v2MuteMember } from '~/server/services/v2/groups';
import { defineV2Handler } from '~/server/utils/v2';

export default defineV2Handler(v2MuteMember);
