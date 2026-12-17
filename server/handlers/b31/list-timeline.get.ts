// B31 自定义列表时间线查询处理器（GET /api/v2/lists/:id/timeline）。
// 职责：经 B31 开关闸门与登录鉴权后校验列表 ID，拉取候选串联帖集合并交由 `defaultUserListStore.timeline`
// 执行列表可见性、成员归属、帖子可见性及双向屏蔽过滤，按帖子 ID 倒序返回时间线。
import { defineEventHandler, getRouterParam } from 'h3';
import { b31Unprocessable } from '../../services/b31/errors';
import { defaultPostThreadStore } from '../../services/b31/post-threads';
import { defaultUserListStore } from '../../services/b31/user-lists';
import { b31HandlerGate } from '../../utils/b31-draft';
import { v2Auth, v2Ok } from '../../utils/v2';

export default defineEventHandler(event => {
  b31HandlerGate(event);
  const auth = v2Auth(event);
  const id = Number(getRouterParam(event, 'id'));
  if (!Number.isInteger(id) || id <= 0) b31Unprocessable('无效列表 ID');
  // 传入当前登录用户的串联帖集合作为时间线源数据，由列表存储层统一做权限与成员过滤
  return v2Ok(defaultUserListStore.timeline(id, auth.userId, defaultPostThreadStore.getAllByAuthor(auth.userId)));
});
