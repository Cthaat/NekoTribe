// GET /api/v2/links/preview
// 抓取并返回外部链接（查询参数 `url`）的标题、摘要与站点名元数据预览。
// 无需占用数据库连接，直接通过 `defineEventHandler` 强制鉴权后委托 `previewLink` 执行 SSRF 防护抓取与 Redis 缓存读取。
import { defineEventHandler, getQuery } from 'h3';
import { previewLink } from '~/server/services/v2/link-preview';
import { v2Auth, v2Ok } from '~/server/utils/v2';

export default defineEventHandler(async (event) => {
  // 强制要求登录态，防止匿名请求滥用服务端出站链接抓取
  v2Auth(event);
  // 校验 URL 合法性并执行带 SSRF 防护的抓取，结果以标准 v2 信封包装返回
  return v2Ok({ preview: await previewLink(getQuery(event).url) });
});
