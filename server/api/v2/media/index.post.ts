// POST /api/v2/media
// 上传通用媒体文件（需 `multipart/form-data`，支持公开或私有作用域）。
// 通过 `defineV2Handler` 托管数据库连接、`safeAuthEntry` 执行错误文案白名单脱敏，强制禁用缓存后委托 `v2UploadMedia` 完成鉴权、类型与 500MB 上限校验及存储落库。
import { v2UploadMedia } from '~/server/services/v2/media';
import { defineV2Handler } from '~/server/utils/v2';
import { safeAuthEntry } from '~/server/utils/auth-entry-errors';
import { setResponseHeader } from 'h3';

export default defineV2Handler(safeAuthEntry(async (event, connection) => {
  // 上传响应包含用户专属媒体元信息与路径，禁止缓存
  setResponseHeader(event, 'Cache-Control', 'private, no-store');
  return await v2UploadMedia(event, connection);
}));
