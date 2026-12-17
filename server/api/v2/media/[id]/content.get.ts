// GET /api/v2/media/:id/content
// 受控鉴权读取私有媒体内容（支持 HTTP `Range` 分段流式输出，强制 `private, no-store`、`nosniff` 与 `attachment` 响应头）。
// 使用原生 `defineEventHandler` 委托 `readPrivateMediaContent`，使其在独立只读事务验权后立即释放数据库连接，避免流式传输长占连接池。
import { defineEventHandler } from 'h3';
import { readPrivateMediaContent } from '~/server/services/v2/private-media';

export default defineEventHandler(readPrivateMediaContent);
