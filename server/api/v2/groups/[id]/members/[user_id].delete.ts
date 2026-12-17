// DELETE /api/v2/groups/:id/members/:user_id 移除群组成员（或成员退群）接口：
// 经 `defineV2Handler` 托管 Oracle 连接与写后缓存失效，
// 委托 `v2RemoveMember` 校验操作者角色权限层级后移除目标成员并记录审计日志。

import { v2RemoveMember } from '~/server/services/v2/groups';
import { defineV2Handler } from '~/server/utils/v2';

export default defineV2Handler(v2RemoveMember);
