// DELETE /api/v2/users/me 路由入口：注销/软删除当前登录用户账号。
// 经 `defineV2Handler` 与 `safeAuthEntry` 包装，委托 `v2DeleteMe` 校验身份、二次确认字段与密码后执行账号注销流程。
import { v2DeleteMe } from '~/server/services/v2/users';
import { defineV2Handler } from '~/server/utils/v2';
import { safeAuthEntry } from '~/server/utils/auth-entry-errors';

export default defineV2Handler(safeAuthEntry(v2DeleteMe));
