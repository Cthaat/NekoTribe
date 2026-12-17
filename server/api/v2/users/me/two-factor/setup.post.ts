// POST /api/v2/users/me/two-factor/setup 路由入口：为当前用户生成待确认的双因素认证（TOTP）密钥与绑定 URI。
// 经 `defineV2Handler` 与 `safeAuthEntry` 包装，委托 `v2StartTwoFactorSetup` 校验密码与未启用前提后写入待确认密钥。
import { v2StartTwoFactorSetup } from '~/server/services/v2/auth';
import { defineV2Handler } from '~/server/utils/v2';
import { safeAuthEntry } from '~/server/utils/auth-entry-errors';

export default defineV2Handler(safeAuthEntry(v2StartTwoFactorSetup));
