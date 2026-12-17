// PUT /api/v2/notifications/:id/restore-status
// 从回收站恢复当前登录用户的单条已软删通知（清空 `deleted_at`、刷新未读提示并广播恢复事件）。
// 经 `defineV2Handler` 与 `safeAuthEntry` 托管连接并清洗异常，禁止响应缓存并通过 `v2SafeRouterId` 严格校验 `id` 后委托 `v2RestoreNotification`。
import { v2RestoreNotification } from '~/server/services/v2/notifications';
import { defineV2Handler } from '~/server/utils/v2';
import { v2SafeRouterId } from '~/server/utils/router-id';
import { safeAuthEntry } from '~/server/utils/auth-entry-errors';
import { setResponseHeader } from 'h3';

export default defineV2Handler(safeAuthEntry(async (event, connection) => {
  // 通知恢复结果属于个人私有状态，禁止缓存
  setResponseHeader(event, 'Cache-Control', 'private, no-store');
  return await v2RestoreNotification(event, connection, v2SafeRouterId(event, 'id'));
}));
