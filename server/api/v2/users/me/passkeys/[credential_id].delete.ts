// DELETE /api/v2/users/me/passkeys/:credential_id 路由入口：移除当前登录用户指定的 Passkey 凭证。
// 经 `defineV2Handler` 与 `safeAuthEntry` 包装，委托 `v2DeletePasskey` 校验 Base64URL 凭证 ID 并确保至少保留一种登录方式（409 防锁死）。
import { v2DeletePasskey } from '~/server/services/v2/passkey-auth';
import { defineV2Handler } from '~/server/utils/v2';
import { safeAuthEntry } from '~/server/utils/auth-entry-errors';

export default defineV2Handler(safeAuthEntry(v2DeletePasskey));
