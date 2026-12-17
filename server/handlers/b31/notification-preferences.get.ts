// B31 用户通知偏好查询处理器（GET /api/v2/notifications/preferences）。
// 职责：经 B31 开关闸门与登录鉴权后，读取当前用户的各渠道通知开关、免打扰时段与时区配置（未配置时返回默认值）。
import { defineEventHandler } from 'h3';
import { defaultNotificationPreferencesStore } from '../../services/b31/notification-preferences';
import { b31HandlerGate } from '../../utils/b31-draft';
import { v2Auth, v2Ok } from '../../utils/v2';

export default defineEventHandler(event => {
  b31HandlerGate(event);
  const auth = v2Auth(event);
  // 按用户 ID 隔离读取通知偏好配置
  return v2Ok(defaultNotificationPreferencesStore.get(auth.userId));
});
