// B31 自定义列表局部更新处理器（PATCH /api/v2/lists/:id）。
// 职责：经 B31 开关闸门与登录鉴权后校验列表 ID 并读取 JSON 请求体，
// 委托 `defaultUserListStore.patch` 核验所有权并按需更新名称、简介或可见性。
import { defineEventHandler, getRouterParam } from 'h3';
import { b31Unprocessable } from '../../services/b31/errors';
import { defaultUserListStore } from '../../services/b31/user-lists';
import { b31HandlerGate } from '../../utils/b31-draft';
import { v2Auth, v2Body, v2Ok } from '../../utils/v2';

export default defineEventHandler(async event => {
  b31HandlerGate(event);
  const auth = v2Auth(event);
  const id = Number(getRouterParam(event, 'id'));
  // 校验列表 ID 合法性后再读取请求体，避免无效请求浪费 JSON 解析开销
  if (!Number.isInteger(id) || id <= 0) b31Unprocessable('无效列表 ID');
  const body = await v2Body(event);
  return v2Ok(defaultUserListStore.patch(id, auth.userId, body));
});
