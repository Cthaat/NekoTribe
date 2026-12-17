// POST /api/v2/media/private
// 上传受控私有媒体文件（需 `multipart/form-data`，传参 `requirePrivateScope = true` 强制限定私有访问作用域）。
// 通过 `defineV2Handler` 托管数据库连接、`safeAuthEntry` 执行错误文案白名单脱敏，禁用缓存后委托 `v2UploadMedia` 执行上传。
import { setResponseHeader } from 'h3';
import { v2UploadMedia } from '~/server/services/v2/media';
import { safeAuthEntry } from '~/server/utils/auth-entry-errors';
import { defineV2Handler } from '~/server/utils/v2';

export default defineV2Handler(safeAuthEntry(async (event, connection) => {
  // 私有媒体上传结果禁止浏览器或代理缓存
  setResponseHeader(event, 'Cache-Control', 'private, no-store');
  return v2UploadMedia(event, connection, true);
}));
