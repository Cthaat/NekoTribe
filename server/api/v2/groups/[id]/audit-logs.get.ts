// GET /api/v2/groups/:id/audit-logs 查询群组管理审计日志接口：
// 经 `defineV2Handler` 托管 Oracle 连接与响应封装，
// 委托 `v2AuditLogs` 核验群管理员权限并分页返回成员/资料/禁言等管理操作审计记录。

import { v2AuditLogs } from '~/server/services/v2/groups';
import { defineV2Handler } from '~/server/utils/v2';

export default defineV2Handler(v2AuditLogs);
