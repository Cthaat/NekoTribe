// 已退役的旧版复数上传路径拦截端点（GET /uploads/**，同目录 .head.ts 复用本处理器）。
// 强制禁止缓存并固定返回 HTTP 410 Gone，引导调用方改用 /storage 路径访问公开文件。
import { defineEventHandler, getRouterParam, setResponseHeader, setResponseStatus } from 'h3';

export default defineEventHandler(event => {
  setResponseHeader(event, 'Cache-Control', 'no-store');
  setResponseStatus(
    event,
    410,
    'Legacy uploads path removed'
  );
  // 剥离查询字符串以规范化回显的废弃请求路径，未命中原路径前缀时按路由参数拼装。
  const rawPath = (event.node.req.originalUrl || event.node.req.url || '').split('?', 1)[0] ?? '';
  const requestedPath = rawPath.startsWith('/uploads/')
    ? rawPath
    : `/uploads/${getRouterParam(event, 'segments') || ''}`;

  return {
    code: 410,
    message:
      'Legacy /uploads path removed. Public files are served from /storage.',
    data: {
      requested_path: requestedPath,
      storage_base: '/storage'
    },
    meta: null
  };
});
