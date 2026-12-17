// B31 帖子串联批量创建处理器（POST /api/v2/posts/threads）。
// 职责：经 B31 开关闸门与登录鉴权后解析请求体，归一化可见性枚举并校验 `items` 数组形态，
// 委托 `defaultPostThreadStore.createThread` 原子创建 1~25 条有序串联帖。
import { defineEventHandler } from 'h3';
import { b31Unprocessable } from '../../services/b31/errors';
import { defaultPostThreadStore } from '../../services/b31/post-threads';
import { b31HandlerGate } from '../../utils/b31-draft';
import { v2Auth, v2Body, v2Ok } from '../../utils/v2';

export default defineEventHandler(async event => {
  b31HandlerGate(event);
  const auth = v2Auth(event);
  const body = await v2Body(event);
  // 仅显式传入 `followers` 或 `private` 时采用受限可见性，其余缺省或未知值统一收敛为 `public`
  const vis = body.visibility === 'followers' || body.visibility === 'private' ? body.visibility : 'public';
  if (!Array.isArray(body.items)) b31Unprocessable('items 必须为数组');
  return v2Ok(defaultPostThreadStore.createThread(auth.userId, body.items, vis));
});
