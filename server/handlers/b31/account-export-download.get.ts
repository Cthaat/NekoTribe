// B31 账号数据导出产物下载处理器（GET /api/v2/account/exports/:id/download）。
// 职责：通过 B31 入口闸门与用户鉴权后，按任务 ID 下载已就绪的个人导出归档文件，
// 直接按产物 MIME 类型返回原始二进制/文本载荷（不包裹 v2 JSON 信封）。
import { defineEventHandler, getRouterParam, setResponseHeader } from 'h3';
import { defaultAccountExportStore } from '../../services/b31/async-exports';
import { b31Unprocessable } from '../../services/b31/errors';
import { b31HandlerGate } from '../../utils/b31-draft';
import { v2Auth } from '../../utils/v2';

export default defineEventHandler(event => {
  // 写入 `private, no-store` 并在 `NUXT_B31_ENABLE=0` 时返回 404
  b31HandlerGate(event);
  const auth = v2Auth(event);
  const id = getRouterParam(event, 'id');
  if (!id) b31Unprocessable('缺少导出任务 ID');
  // 存储层内部复核任务归属权、就绪状态与 24 小时 TTL 过期状态
  const file = defaultAccountExportStore.download(auth.userId, id);
  setResponseHeader(event, 'Content-Type', file.contentType);
  return file.payload;
});
