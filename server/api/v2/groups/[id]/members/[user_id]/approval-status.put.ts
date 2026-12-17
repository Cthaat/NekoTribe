// PUT /api/v2/groups/:id/members/:user_id/approval-status 审批群组成员入群申请接口：
// 经 `defineV2Handler` 托管 Oracle 连接与写后缓存失效，
// 委托 `v2ApproveMember` 校验群管理权限并将待审成员状态更新为通过或拒绝。

import { v2ApproveMember } from '~/server/services/v2/groups';
import { defineV2Handler } from '~/server/utils/v2';

export default defineV2Handler(v2ApproveMember);
