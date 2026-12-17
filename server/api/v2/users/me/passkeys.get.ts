// GET /api/v2/users/me/passkeys 路由入口：查询当前登录用户已登记的 WebAuthn Passkey 脱敏摘要列表。
// 经 `defineV2Handler` 与 `safeAuthEntry` 包装，直接委托 `v2ListPasskeys`（不暴露底层公钥材料并禁缓存）。
import { v2ListPasskeys } from '~/server/services/v2/passkey-auth';
import { defineV2Handler } from '~/server/utils/v2';
import { safeAuthEntry } from '~/server/utils/auth-entry-errors';

export default defineV2Handler(safeAuthEntry(v2ListPasskeys));
