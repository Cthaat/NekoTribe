// PATCH /api/v2/users/me/email 路由入口：修改当前登录用户的绑定邮箱（需校验密码与新邮箱唯一性）。
// 经 `defineV2Handler` 与 `safeAuthEntry` 包装后直接委托 `v2ChangeEmail` 完成校验与落库。
import { v2ChangeEmail } from '~/server/services/v2/users';
import { defineV2Handler } from '~/server/utils/v2';
import { safeAuthEntry } from '~/server/utils/auth-entry-errors';

export default defineV2Handler(safeAuthEntry(v2ChangeEmail));
