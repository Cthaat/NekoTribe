// DELETE /api/v2/groups/:id/members/current
// 当前登录用户主动退出指定群组；禁止客户端与代理缓存响应。
// 路由层解码并严格校验路径参数 `id` 为规范正安全整数，再委托 `v2LeaveGroup` 完成鉴权与行锁退群事务（禁止群主退群或封禁成员清记录）。
import { v2LeaveGroup } from '~/server/services/v2/groups';
import { setResponseHeader } from 'h3';
import { defineV2Handler, v2BadRequest, v2RouterParam } from '~/server/utils/v2';

export default defineV2Handler((event, connection) => {
  // 成员状态变更属于私有写操作，禁止缓存响应
  setResponseHeader(event, 'Cache-Control', 'private, no-store');
  // 解码并严格校验群组 ID 为无前导零的正安全整数，异常编码或越界一律返回 400
  let raw: string;
  try { raw = decodeURIComponent(v2RouterParam(event, 'id')); }
  catch { v2BadRequest('id 参数错误'); }
  const id = Number(raw);
  if (!/^[1-9][0-9]*$/.test(raw) || !Number.isSafeInteger(id)) v2BadRequest('id 参数错误');
  return v2LeaveGroup(event, connection, id);
});
