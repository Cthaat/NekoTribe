// GET /api/v2/notifications
// 分页查询当前登录用户的通知列表（支持按 `type`、仅未读及回收站 `show_deleted` 筛选）。
// 经 `defineV2Handler` 与 `safeAuthEntry` 托管连接并清洗异常，强制禁用缓存后委托 `v2ListNotifications`。
import { setResponseHeader } from 'h3';
import { v2ListNotifications } from '~/server/services/v2/notifications';
import { defineV2Handler } from '~/server/utils/v2';
import { safeAuthEntry } from '~/server/utils/auth-entry-errors';

export default defineV2Handler(safeAuthEntry(async (event, connection) => {
  // 个人通知列表属于私密实时数据，禁止浏览器或代理缓存
  setResponseHeader(event, 'Cache-Control', 'private, no-store');
  return await v2ListNotifications(event, connection);
}));
