// DELETE /api/v2/notifications/:id
// 软删除当前登录用户的单条未删通知（写入 `deleted_at` 并广播实时删除事件）。
// 经 `defineV2Handler` 与 `safeAuthEntry` 托管连接并清洗非白名单异常，禁止响应缓存并通过 `v2SafeRouterId` 严格校验 `id` 后委托 `v2DeleteNotification`。
import { v2DeleteNotification } from '~/server/services/v2/notifications';
import { defineV2Handler } from '~/server/utils/v2';
import { v2SafeRouterId } from '~/server/utils/router-id';
import { safeAuthEntry } from '~/server/utils/auth-entry-errors';
import { setResponseHeader } from 'h3';

export default defineV2Handler(safeAuthEntry(async (event, connection) => {
  // 个人通知变更响应禁止任何中间层缓存
  setResponseHeader(event, 'Cache-Control', 'private, no-store');
  return await v2DeleteNotification(event, connection, v2SafeRouterId(event, 'id'));
}));
