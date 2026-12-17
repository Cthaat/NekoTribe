// POST /api/v2/auth/passkeys/authentication/options 获取 Passkey 登录挑战选项接口：
// 经 `defineV2Handler` 与 `safeAuthEntry` 包装，以 `'login'` 模式调用 `v2PasskeyOptions`，
// 生成 WebAuthn 认证挑战（challenge）及允许使用的凭证描述。

import { v2PasskeyOptions } from '~/server/services/v2/passkey-auth';
import { defineV2Handler } from '~/server/utils/v2';
import { safeAuthEntry } from '~/server/utils/auth-entry-errors';

export default defineV2Handler(safeAuthEntry((event, connection) => v2PasskeyOptions(event, connection, 'login')));
