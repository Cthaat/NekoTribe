// DELETE /api/v2/users/me/two-factor 路由入口：关闭当前登录用户的双因素认证（2FA）。
// 经 `defineV2Handler` 与 `safeAuthEntry` 包装，委托 `v2DisableTwoFactor` 校验身份凭据/动态码后关闭 2FA 并禁缓存。
import { v2DisableTwoFactor } from '~/server/services/v2/auth';
import { defineV2Handler } from '~/server/utils/v2';
import { safeAuthEntry } from '~/server/utils/auth-entry-errors';

export default defineV2Handler(safeAuthEntry(v2DisableTwoFactor));
