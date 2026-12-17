// POST /api/v2/auth/registration 新用户注册接口：
// 经 `defineV2Handler` 托管数据库连接、`safeAuthEntry` 清洗公开错误文案，
// 委托 `v2Register` 校验注册信息与验证码、落库新账号并签发初始会话。

import { v2Register } from '~/server/services/v2/auth';
import { defineV2Handler } from '~/server/utils/v2';
import { safeAuthEntry } from '~/server/utils/auth-entry-errors';

export default defineV2Handler(safeAuthEntry(v2Register));
