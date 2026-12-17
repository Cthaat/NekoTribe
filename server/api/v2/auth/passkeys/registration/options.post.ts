// POST /api/v2/auth/passkeys/registration/options 获取 Passkey 注册挑战选项接口：
// 经 `defineV2Handler` 与 `safeAuthEntry` 包装，以 `'register'` 模式调用 `v2PasskeyOptions`，
// 为当前登录用户生成 WebAuthn 凭证创建挑战与排除列表。

import { v2PasskeyOptions } from '~/server/services/v2/passkey-auth';
import { defineV2Handler } from '~/server/utils/v2';
import { safeAuthEntry } from '~/server/utils/auth-entry-errors';

export default defineV2Handler(safeAuthEntry((event, connection) => v2PasskeyOptions(event, connection, 'register')));
