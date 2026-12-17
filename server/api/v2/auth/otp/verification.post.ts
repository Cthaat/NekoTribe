// POST /api/v2/auth/otp/verification 核验一次性验证码（OTP）接口：
// 经 `defineV2Handler` 与 `safeAuthEntry` 包装后委托 `v2VerifyOtp`，
// 校验 `verification_id` 与验证码有效性、扣减尝试次数并推进验证通过状态。

import { v2VerifyOtp } from '~/server/services/v2/auth';
import { defineV2Handler } from '~/server/utils/v2';
import { safeAuthEntry } from '~/server/utils/auth-entry-errors';

export default defineV2Handler(safeAuthEntry(v2VerifyOtp));
