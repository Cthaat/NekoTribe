// PUT /api/v2/notifications/read-status
// 批量更新当前登录用户通知的已读/未读状态（未传或传空 `notification_ids` 更新全部未删通知，否则最多 1000 条正整数 ID）。
// 经 `defineV2Handler` 与 `safeAuthEntry` 托管连接并清洗异常，强制禁用缓存后委托 `v2BatchSetNotificationReadStatus`。
import { v2BatchSetNotificationReadStatus } from '~/server/services/v2/notifications';
import { defineV2Handler } from '~/server/utils/v2';
import { safeAuthEntry } from '~/server/utils/auth-entry-errors';
import { setResponseHeader } from 'h3';

export default defineV2Handler(safeAuthEntry(async (event, connection) => {
  // 批量已读写操作响应禁止缓存
  setResponseHeader(event, 'Cache-Control', 'private, no-store');
  return await v2BatchSetNotificationReadStatus(event, connection);
}));
