// B31 账号数据异步导出创建处理器（POST /api/v2/account/exports）。
// 职责：经 B31 开关闸门与登录鉴权后解析请求体中的导出格式（json/markdown/zip），
// 并委托 `defaultAccountExportStore.createJob` 执行单用户并发互斥检查与任务创建。
import { defineEventHandler } from 'h3';
import { defaultAccountExportStore } from '../../services/b31/async-exports';
import { b31HandlerGate } from '../../utils/b31-draft';
import { v2Auth, v2Body, v2Ok } from '../../utils/v2';

export default defineEventHandler(async event => {
  b31HandlerGate(event);
  const auth = v2Auth(event);
  const body = await v2Body(event);
  // 格式白名单与单用户活跃任务冲突校验由 `createJob` 内部统一保障
  return v2Ok(defaultAccountExportStore.createJob(auth.userId, body.format));
});
