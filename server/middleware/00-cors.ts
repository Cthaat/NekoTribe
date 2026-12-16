// 全局 CORS 跨域处理中间件（前缀 00- 保证早于准入限流与鉴权中间件执行）。
// 仅对 /api/ 与公开存储路径生效：合并 Vary 头、下发白名单 CORS 响应头，并在 OPTIONS 预检阶段提前结束请求。
import {
  defineEventHandler,
  getHeader,
  getRequestURL,
  getResponseHeader,
  setResponseHeader,
  setResponseStatus
} from 'h3';
import { corsHeadersForRequest, isPublicStoragePath, mergeCorsVary } from '../utils/cors';

// Nitro registers server middleware by filename: preflight must finish before auth.
export default defineEventHandler(event => {
  const path = getRequestURL(event).pathname;
  // 非 API 与非公开存储路径（如 SSR 页面或静态资源）直接放行，不干预响应头。
  if (!path.startsWith('/api/') && !isPublicStoragePath(path)) return;
  // 合并 Origin/预检相关 Vary 项，防止代理缓存将不同来源的跨域响应混用。
  setResponseHeader(event, 'Vary', mergeCorsVary(getResponseHeader(event, 'Vary')));
  const preflight = event.method === 'OPTIONS';
  const origin = getHeader(event, 'origin');
  const headers = corsHeadersForRequest({
    path,
    origin,
    requestHeaders: preflight ? getHeader(event, 'access-control-request-headers') : undefined,
    requestMethod: preflight ? getHeader(event, 'access-control-request-method') : undefined
  });
  if (headers) {
    for (const [name, value] of Object.entries(headers)) setResponseHeader(event, name, value);
  }
  // 预检请求在此直接短路返回：携带了未授权 Origin 返回 403，其余返回 204 无内容。
  if (preflight) {
    setResponseStatus(event, origin && !headers ? 403 : 204);
    return '';
  }
});
