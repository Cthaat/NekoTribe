// B31 用户自定义列表集合查询处理器（GET /api/v2/lists）。
// 职责：经 B31 开关闸门与登录鉴权后，按 ID 升序返回当前用户拥有的全部自定义列表摘要。
import { defineEventHandler } from 'h3';
import { defaultUserListStore } from '../../services/b31/user-lists';
import { b31HandlerGate } from '../../utils/b31-draft';
import { v2Auth, v2Ok } from '../../utils/v2';

export default defineEventHandler(event => {
  b31HandlerGate(event);
  const auth = v2Auth(event);
  // 仅返回当前登录用户作为所有者创建的列表
  return v2Ok(defaultUserListStore.ownedLists(auth.userId));
});
