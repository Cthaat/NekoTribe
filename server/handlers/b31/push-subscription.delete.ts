// B31 Web Push 推送订阅解绑处理器（DELETE /api/v2/push/subscriptions/:id）。
// 职责：经 B31 开关闸门与登录鉴权后校验订阅 ID，委托 `defaultPushSubscriptionStore.remove`
// 按用户归属权删除指定设备推送订阅（非本人或不存在时返回 404）。
import { defineEventHandler, getRouterParam } from 'h3';
import { defaultPushSubscriptionStore } from '../../services/b31/push-subscriptions';
import { b31HandlerGate } from '../../utils/b31-draft';
import { v2Auth, v2Ok, v2Unprocessable } from '../../utils/v2';

export default defineEventHandler(event => {
  b31HandlerGate(event);
  const auth = v2Auth(event);
  const id = getRouterParam(event, 'id');
  // 缺少订阅 ID 路径参数时返回 422
  if (!id) v2Unprocessable('缺少订阅 ID');
  return v2Ok(defaultPushSubscriptionStore.remove(auth.userId, id));
});
