// POST /api/v2/moderation/users/:user_id/actions
// 审核员对单个用户执行处罚或备注动作（事务内原子完成状态校验、会话吊销、限制生效与审计落库）。
// 经 `defineV2Handler` 托管数据库连接并由 `safeAuthEntry` 清洗非白名单异常，委托 `v2ModerateUser` 禁用缓存并校验审核权限与规范正整数 `user_id`。
import { v2ModerateUser } from '~/server/services/v2/moderation-user-actions';
import { safeAuthEntry } from '~/server/utils/auth-entry-errors';
import { defineV2Handler } from '~/server/utils/v2';

export default defineV2Handler(safeAuthEntry(v2ModerateUser));
