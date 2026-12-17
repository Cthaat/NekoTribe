// B31 自定义列表删除处理器（DELETE /api/v2/lists/:id）。
// 职责：经 B31 开关闸门与登录鉴权后校验列表正整数 ID，委托 `defaultUserListStore.remove`
// 核验列表所有权并执行删除（非所有者统一返回 404）。
import { defineEventHandler, getRouterParam } from 'h3';
import { b31Unprocessable } from '../../services/b31/errors';
import { defaultUserListStore } from '../../services/b31/user-lists';
import { b31HandlerGate } from '../../utils/b31-draft';
import { v2Auth, v2Ok } from '../../utils/v2';

export default defineEventHandler(event => {
  b31HandlerGate(event);
  const auth = v2Auth(event);
  const id = Number(getRouterParam(event, 'id'));
  // 校验路径参数为有效正整数 ID
  if (!Number.isInteger(id) || id <= 0) b31Unprocessable('无效列表 ID');
  return v2Ok(defaultUserListStore.remove(id, auth.userId));
});
