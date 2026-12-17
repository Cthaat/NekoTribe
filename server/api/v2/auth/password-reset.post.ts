// POST /api/v2/auth/password-reset 账号密码重置接口：
// 经 `defineV2Handler` 托管数据库连接、`safeAuthEntry` 过滤敏感异常，
// 委托 `v2PasswordReset` 核验前置验证码状态并更新账号密码。

import { v2PasswordReset } from '~/server/services/v2/auth';
import { defineV2Handler } from '~/server/utils/v2';
import { safeAuthEntry } from '~/server/utils/auth-entry-errors';

export default defineV2Handler(safeAuthEntry(v2PasswordReset));
