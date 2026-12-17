// B31 用户通知偏好局部更新处理器（PATCH /api/v2/notifications/preferences）。
// 职责：经 B31 开关闸门与登录鉴权后解析补丁请求体，委托 `defaultNotificationPreferencesStore.patch`
// 校验布尔开关、`HH:MM` 免打扰起止时间及 IANA 时区后落库更新。
import { defineEventHandler } from 'h3';
import { defaultNotificationPreferencesStore } from '../../services/b31/notification-preferences';
import { b31HandlerGate } from '../../utils/b31-draft';
import { v2Auth, v2Body, v2Ok } from '../../utils/v2';

export default defineEventHandler(async event => {
  b31HandlerGate(event);
  const auth = v2Auth(event);
  const body = await v2Body(event);
  // 字段白名单、时间格式与 IANA 时区合法性由存储层统一校验
  return v2Ok(defaultNotificationPreferencesStore.patch(auth.userId, body));
});
