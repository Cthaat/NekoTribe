// B31 账号数据导出任务状态查询处理器（GET /api/v2/account/exports/:id）。
// 职责：经 B31 开关闸门与登录鉴权后，校验导出任务 ID 并查询当前用户对应任务的执行状态与过期元数据。
import { defineEventHandler, getRouterParam } from 'h3';
import { defaultAccountExportStore } from '../../services/b31/async-exports';
import { b31Unprocessable } from '../../services/b31/errors';
import { b31HandlerGate } from '../../utils/b31-draft';
import { v2Auth, v2Ok } from '../../utils/v2';

export default defineEventHandler(event => {
  // 强制设置私有禁缓存并检查 B31 特性开关
  b31HandlerGate(event);
  const auth = v2Auth(event);
  const id = getRouterParam(event, 'id');
  if (!id) b31Unprocessable('缺少导出任务 ID');
  // 委托导出任务存储执行归属权校验与惰性 TTL 过期收敛
  return v2Ok(defaultAccountExportStore.getStatus(auth.userId, id));
});
