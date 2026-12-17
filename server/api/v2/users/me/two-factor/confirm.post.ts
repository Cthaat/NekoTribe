// POST /api/v2/users/me/two-factor/confirm 路由入口：验证 TOTP 一次性动态码以正式启用双因素认证。
// 经 `defineV2Handler` 与 `safeAuthEntry` 包装，委托 `v2ConfirmTwoFactorSetup` 核验待激活密钥与动态码并提交启用状态。
import { v2ConfirmTwoFactorSetup } from '~/server/services/v2/auth';
import { defineV2Handler } from '~/server/utils/v2';
import { safeAuthEntry } from '~/server/utils/auth-entry-errors';

export default defineV2Handler(safeAuthEntry(v2ConfirmTwoFactorSetup));
