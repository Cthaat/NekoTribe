// POST /api/v2/auth/passkeys/authentication/verification 校验 Passkey 登录断言接口：
// 经 `defineV2Handler` 与 `safeAuthEntry` 包装，以 `'login'` 模式调用 `v2PasskeyVerify`，
// 验证 WebAuthn 客户端签名与计数防重放，通过后签发用户登录会话。

import { v2PasskeyVerify } from '~/server/services/v2/passkey-auth';
import { defineV2Handler } from '~/server/utils/v2';
import { safeAuthEntry } from '~/server/utils/auth-entry-errors';

export default defineV2Handler(safeAuthEntry((event, connection) => v2PasskeyVerify(event, connection, 'login')));
