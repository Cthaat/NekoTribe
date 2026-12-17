// PUT /api/v2/notifications/:id/read-status
// 更新当前登录用户单条通知的已读/未读状态（维护 `read_at`、刷新未读提示并广播实时同步事件）。
// 经 `defineV2Handler` 与 `safeAuthEntry` 托管连接并清洗异常，禁止响应缓存并通过 `v2SafeRouterId` 严格校验 `id` 后委托 `v2SetNotificationReadStatus`。
import { v2SetNotificationReadStatus } from '~/server/services/v2/notifications';
import { defineV2Handler } from '~/server/utils/v2';
import { v2SafeRouterId } from '~/server/utils/router-id';
import { safeAuthEntry } from '~/server/utils/auth-entry-errors';
import { setResponseHeader } from 'h3';

export default defineV2Handler(safeAuthEntry(async (event, connection) => {
  // 个人通知已读状态响应禁止缓存
  setResponseHeader(event, 'Cache-Control', 'private, no-store');
  return await v2SetNotificationReadStatus(
    event,
    connection,
    v2SafeRouterId(event, 'id')
  );
}));
