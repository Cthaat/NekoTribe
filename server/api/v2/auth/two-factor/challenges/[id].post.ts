// POST /api/v2/auth/two-factor/challenges/:id 完成指定双因素认证（2FA）登录挑战接口（路径传参形式）：
// 经 `defineV2Handler` 与 `safeAuthEntry` 包装，提取路径参数 `:id` 作为挑战 ID 传入 `v2CompleteTwoFactorLogin`，
// 校验 2FA 验证码并完成登录会话签发。

import { v2CompleteTwoFactorLogin } from '~/server/services/v2/auth';
import {
  defineV2Handler,
  v2RouterParam
} from '~/server/utils/v2';
import { safeAuthEntry } from '~/server/utils/auth-entry-errors';

export default defineV2Handler(safeAuthEntry((event, connection) =>
  v2CompleteTwoFactorLogin(
    event,
    connection,
    v2RouterParam(event, 'id')
  )
));
