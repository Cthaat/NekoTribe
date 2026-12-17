// B31 帖子串联详情查询处理器（GET /api/v2/posts/:id/thread）。
// 职责：经 B31 开关闸门与登录鉴权后校验锚点帖子 ID，委托 `defaultPostThreadStore.getThread`
// 基于当前查看者身份过滤可见串联节点并按 `threadPosition` 升序返回整条串联。
import { defineEventHandler, getRouterParam } from 'h3';
import { b31Unprocessable } from '../../services/b31/errors';
import { defaultPostThreadStore } from '../../services/b31/post-threads';
import { b31HandlerGate } from '../../utils/b31-draft';
import { v2Auth, v2Ok } from '../../utils/v2';

export default defineEventHandler(event => {
  b31HandlerGate(event);
  const auth = v2Auth(event);
  const id = Number(getRouterParam(event, 'id'));
  // 前置校验路径参数为有效正整数帖子 ID
  if (!Number.isInteger(id) || id <= 0) b31Unprocessable('无效帖子 ID');
  // 锚点帖不存在或对当前查看者不可见时由存储层统一抛出 404
  return v2Ok(defaultPostThreadStore.getThread(id, { viewerId: auth.userId }));
});
