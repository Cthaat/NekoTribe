// B31 Web Push 推送订阅列表查询处理器（GET /api/v2/push/subscriptions）。
// 职责：经 B31 开关闸门与登录鉴权后，返回当前用户已绑定的脱敏设备订阅列表（不含 `p256dh`/`auth` 密钥）。
import { defineEventHandler } from 'h3';
import { defaultPushSubscriptionStore } from '../../services/b31/push-subscriptions';
import { b31HandlerGate } from '../../utils/b31-draft';
import { v2Auth, v2Ok } from '../../utils/v2';

export default defineEventHandler(event => {
  b31HandlerGate(event);
  const auth = v2Auth(event);
  // 存储层仅返回脱敏元数据，严格隔离推送加密密钥
  return v2Ok(defaultPushSubscriptionStore.list(auth.userId));
});
