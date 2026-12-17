// POST /api/v2/auth/otp 申请发送一次性验证码（OTP）接口：
// 经 `defineV2Handler` 托管 Oracle 连接、`safeAuthEntry` 按公开文案白名单脱敏异常，
// 委托 `v2CreateOtp` 完成目标账号校验、发送频控及邮件/短信验证码投递。

import { v2CreateOtp } from '~/server/services/v2/auth';
import { defineV2Handler } from '~/server/utils/v2';
import { safeAuthEntry } from '~/server/utils/auth-entry-errors';

export default defineV2Handler(safeAuthEntry(v2CreateOtp));
