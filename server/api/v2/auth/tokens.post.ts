// POST /api/v2/auth/tokens 账号密码登录并签发令牌接口：
// 经 `defineV2Handler` 托管数据库连接、`safeAuthEntry` 清洗认证入口错误，
// 委托 `v2Login` 校验凭证、处理 2FA 挑战分支或签发访问/刷新令牌。

import { v2Login } from '~/server/services/v2/auth';
import { defineV2Handler } from '~/server/utils/v2';
import { safeAuthEntry } from '~/server/utils/auth-entry-errors';

export default defineV2Handler(safeAuthEntry(v2Login));
