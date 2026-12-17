// B31 自定义列表添加成员处理器（POST /api/v2/lists/:id/members/:userId）。
// 职责：经 B31 开关闸门与登录鉴权后，校验列表及目标用户正整数 ID，
// 委托 `defaultUserListStore.addMember` 执行所有权、双向屏蔽关系及单列表成员上限（200）校验并幂等写入。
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
  // 前置拒绝非正整数路径参数，避免将非法数值透传至存储层
  if (!Number.isInteger(id) || id <= 0 || !Number.isInteger(userId) || userId <= 0) {
    b31Unprocessable('无效列表或用户 ID');
  }
  return v2Ok(defaultUserListStore.addMember(id, auth.userId, userId));
});
