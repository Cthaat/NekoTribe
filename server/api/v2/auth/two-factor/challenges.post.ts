// POST /api/v2/auth/two-factor/challenges 完成双因素认证（2FA）登录挑战接口（请求体传参形式）：
// 经 `defineV2Handler` 与 `safeAuthEntry` 托管连接并清洗异常，
// 委托 `v2CompleteTwoFactorLogin` 从请求体读取 `challenge_id` 与验证码完成二次鉴权并签发令牌。

import { v2CompleteTwoFactorLogin } from '~/server/services/v2/auth';
import { defineV2Handler } from '~/server/utils/v2';
import { safeAuthEntry } from '~/server/utils/auth-entry-errors';

export default defineV2Handler(safeAuthEntry(v2CompleteTwoFactorLogin));
