// B31 用户自定义列表创建处理器（POST /api/v2/lists）。
// 职责：经 B31 开关闸门与登录鉴权后解析请求体，委托 `defaultUserListStore.create`
// 校验单用户 20 个列表上限及名称/简介/可见性字段并创建新列表。
import { defineEventHandler } from 'h3';
import { defaultUserListStore } from '../../services/b31/user-lists';
import { b31HandlerGate } from '../../utils/b31-draft';
import { v2Auth, v2Body, v2Ok } from '../../utils/v2';

export default defineEventHandler(async event => {
  b31HandlerGate(event);
  const auth = v2Auth(event);
  const body = await v2Body(event);
  // 缺省可见性在存储层默认回退为 `private`，防止误建公开列表
  return v2Ok(defaultUserListStore.create(auth.userId, body));
});
