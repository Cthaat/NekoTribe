// B31 Web Push 推送订阅注册/更新处理器（POST /api/v2/push/subscriptions）。
// 职责：经 B31 开关闸门与登录鉴权后提取 `endpoint`、`keys` 及设备 `userAgent`，
// 委托 `defaultPushSubscriptionStore.upsert` 执行防 SSRF 校验、密钥验证与单用户 10 条上限控制后幂等落库。
import { defineEventHandler, getHeader } from 'h3';
import { defaultPushSubscriptionStore } from '../../services/b31/push-subscriptions';
import { b31HandlerGate } from '../../utils/b31-draft';
import { v2Auth, v2Body, v2Ok } from '../../utils/v2';

export default defineEventHandler(async event => {
  b31HandlerGate(event);
  const auth = v2Auth(event);
  const body = await v2Body(event);
  // 若请求体未显式上报 `userAgent`，自动回退读取 HTTP `User-Agent` 头用于设备识别
  const record = defaultPushSubscriptionStore.upsert(auth.userId, {
    endpoint: body.endpoint,
    keys: body.keys,
    userAgent: body.userAgent ?? getHeader(event, 'user-agent')
  });
  return v2Ok(record);
});
