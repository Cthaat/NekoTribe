// B31 单个自定义列表详情处理器（GET /api/v2/lists/:id）。
// 职责：经 B31 开关闸门与登录鉴权后校验列表 ID，委托 `defaultUserListStore.get` 读取列表摘要
//（私有列表对非所有者返回 404 以避免暴露存在性）。
import { defineEventHandler, getRouterParam } from 'h3';
import { b31Unprocessable } from '../../services/b31/errors';
import { defaultUserListStore } from '../../services/b31/user-lists';
import { b31HandlerGate } from '../../utils/b31-draft';
import { v2Auth, v2Ok } from '../../utils/v2';

export default defineEventHandler(event => {
  b31HandlerGate(event);
  const auth = v2Auth(event);
  const id = Number(getRouterParam(event, 'id'));
  // 拒绝非正整数路径参数
  if (!Number.isInteger(id) || id <= 0) b31Unprocessable('无效列表 ID');
  return v2Ok(defaultUserListStore.get(id, auth.userId));
});
