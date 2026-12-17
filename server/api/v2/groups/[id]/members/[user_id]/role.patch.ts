// PATCH /api/v2/groups/:id/members/:user_id/role
// 变更指定群组成员的角色（admin / moderator / member）。
// 通过 `defineV2Handler` 托管数据库连接与结构化日志，由 `v2ChangeMemberRole` 完成鉴权、路径参数与请求体校验及事务写入。
import { v2ChangeMemberRole } from '~/server/services/v2/groups';
import { defineV2Handler } from '~/server/utils/v2';

export default defineV2Handler(v2ChangeMemberRole);
