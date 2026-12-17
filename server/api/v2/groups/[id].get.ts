// GET /api/v2/groups/:id 获取单个群组详情接口：
// 经 `defineV2Handler` 托管连接并设置 `private, no-store`（响应随用户成员态与私有群权限变化），
// 显式解码 `:id` 拦截畸形百分号编码并严格校验为安全正整数后，委托 `v2GetGroupById` 查询详情。

import { v2GetGroupById } from '~/server/services/v2/groups';
import { setResponseHeader } from 'h3';
import { defineV2Handler, v2BadRequest, v2RouterParam } from '~/server/utils/v2';

export default defineV2Handler((event, connection) => {
  setResponseHeader(event, 'Cache-Control', 'private, no-store');
  // 显式捕获非法 URI 百分号编码，避免 decodeURIComponent 抛出未捕获 URIError（500）
  let raw: string;
  try { raw = decodeURIComponent(v2RouterParam(event, 'id')); }
  catch { v2BadRequest('id 参数错误'); }
  // 校验解码后的群组 ID 必须为无前导零且在安全整数范围内的正整数
  const id = Number(raw);
  if (!/^[1-9][0-9]*$/.test(raw) || !Number.isSafeInteger(id)) v2BadRequest('id 参数错误');
  return v2GetGroupById(event, connection, id);
});
