// B31 自定义列表移除成员处理器（DELETE /api/v2/lists/:id/members/:userId）。
// 职责：经 B31 开关闸门与登录鉴权后，严格校验列表与目标用户正整数 ID，
// 委托 `defaultUserListStore.removeMember` 校验列表所有权并幂等移除成员。
import { defineEventHandler, getRouterParam } from 'h3';
import { b31Unprocessable } from '../../services/b31/errors';
import { defaultUserListStore } from '../../services/b31/user-lists';
import { b31HandlerGate } from '../../utils/b31-draft';
import { v2Auth, v2Ok } from '../../utils/v2';

export default defineEventHandler(event => {
  b31HandlerGate(event);
  const auth = v2Auth(event);
  const id = Number(getRouterParam(event, 'id'));
  const userId = Number(getRouterParam(event, 'userId'));
  // 入口前置校验路径参数必须为正整数，拦截 NaN、小数及非正值
  if (!Number.isInteger(id) || id <= 0 || !Number.isInteger(userId) || userId <= 0) {
    b31Unprocessable('无效列表或用户 ID');
  }
  return v2Ok(defaultUserListStore.removeMember(id, auth.userId, userId));
});
