// PATCH /api/v2/users/me/settings 路由入口：局部更新当前登录用户的账户偏好设置（禁止直接修改 `two_factor_enabled`）。
// 经 `defineV2Handler` 与 `safeAuthEntry` 包装后直接委托 `v2PatchSettings` 校验参数并落库。
import { v2PatchSettings } from '~/server/services/v2/users';
import { defineV2Handler } from '~/server/utils/v2';
import { safeAuthEntry } from '~/server/utils/auth-entry-errors';

export default defineV2Handler(safeAuthEntry(v2PatchSettings));
