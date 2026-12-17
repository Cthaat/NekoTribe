// GET /api/v2/groups/:id/members
// 分页查询指定群组的成员列表（支持按角色与成员状态过滤）。
// 路由层禁用缓存、前置执行 `v2Auth` 登录鉴权并严格校验路径参数 `id`，随后委托 `v2GroupMembers` 执行访问权限判定与分页查询。
import { v2GroupMembers } from '~/server/services/v2/groups';
import { setResponseHeader } from 'h3';
import {
  defineV2Handler,
  v2Auth,
  v2BadRequest,
  v2RouterParam
} from '~/server/utils/v2';

export default defineV2Handler((event, connection) => {
  // 群成员列表受成员权限与可见性约束，禁止共享或本地缓存
  setResponseHeader(event, 'Cache-Control', 'private, no-store');
  // 前置鉴权，未登录请求在解析路径参数前直接返回 401
  v2Auth(event);
  // 解码并严格校验群组 ID 为无前导零的正安全整数
  let raw: string;
  try { raw = decodeURIComponent(v2RouterParam(event, 'id')); }
  catch { v2BadRequest('id 参数错误'); }
  const id = Number(raw);
  if (!/^[1-9][0-9]*$/.test(raw) || !Number.isSafeInteger(id)) v2BadRequest('id 参数错误');
  return v2GroupMembers(event, connection, id);
});
