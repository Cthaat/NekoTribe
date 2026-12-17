// GET /api/v2/users/me/export 路由入口：将当前用户的帖子与收藏记录按 `json` 或 `markdown` 附件格式导出下载。
// 使用原生 `defineEventHandler` 委托 `exportAccountData`，因为响应为原始附件流/文本而非标准 `V2Response` JSON 信封。
import { defineEventHandler } from 'h3';
import { exportAccountData } from '~/server/services/v2/account-resources';

export default defineEventHandler(exportAccountData);
