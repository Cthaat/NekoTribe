// GET /api/v2/users/me/settings 路由入口：读取当前登录用户的隐私、通知及 AI 情感模型等偏好设置。
// 经 `defineV2Handler` 与 `safeAuthEntry` 包装后直接委托 `v2GetSettings` 处理。
import { v2GetSettings } from '~/server/services/v2/users';
import { defineV2Handler } from '~/server/utils/v2';
import { safeAuthEntry } from '~/server/utils/auth-entry-errors';

export default defineV2Handler(safeAuthEntry(v2GetSettings));
