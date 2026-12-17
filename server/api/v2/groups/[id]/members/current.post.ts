// POST /api/v2/groups/:id/members/current
// 当前登录用户加入或申请加入指定群组（支持可选 JSON 请求体中的 `invite_code`）。
// 路由层禁用缓存并严格校验路径参数 `id` 为规范正安全整数，再委托 `v2JoinGroup` 完成鉴权、邀请码解析与入群事务。
import { v2JoinGroup } from '~/server/services/v2/groups';
import { setResponseHeader } from 'h3';
import { defineV2Handler, v2BadRequest, v2RouterParam } from '~/server/utils/v2';

export default defineV2Handler((event, connection) => {
  // 入群状态响应因用户身份而异，禁止缓存
  setResponseHeader(event, 'Cache-Control', 'private, no-store');
  // 解码并严格校验群组 ID 为无前导零的正安全整数，拒绝非法编码与精度溢出
  let raw: string;
  try { raw = decodeURIComponent(v2RouterParam(event, 'id')); }
  catch { v2BadRequest('id 参数错误'); }
  const id = Number(raw);
  if (!/^[1-9][0-9]*$/.test(raw) || !Number.isSafeInteger(id)) v2BadRequest('id 参数错误');
  return v2JoinGroup(event, connection, id);
});
