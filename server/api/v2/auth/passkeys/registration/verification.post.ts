// POST /api/v2/auth/passkeys/registration/verification 校验并绑定 Passkey 注册凭证接口：
// 经 `defineV2Handler` 与 `safeAuthEntry` 包装，以 `'register'` 模式调用 `v2PasskeyVerify`，
// 校验客户端提交的注册 attestation 响应并将公钥凭证绑定至当前账号。

import { v2PasskeyVerify } from '~/server/services/v2/passkey-auth';
import { defineV2Handler } from '~/server/utils/v2';
import { safeAuthEntry } from '~/server/utils/auth-entry-errors';

export default defineV2Handler(safeAuthEntry((event, connection) => v2PasskeyVerify(event, connection, 'register')));
