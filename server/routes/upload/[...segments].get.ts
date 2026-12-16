// 已退役的旧版单数上传路径拦截端点（GET /upload/**，同目录 .head.ts 复用本处理器）。
// 强制禁止缓存并固定返回 HTTP 410 Gone，提示调用方所有公开文件已统一迁移至 /storage 路径提供访问。
import {
  defineEventHandler,
  getRouterParam,
  setResponseHeader,
  setResponseStatus
} from 'h3';

export default defineEventHandler(event => {
  setResponseHeader(event, 'Cache-Control', 'no-store');
  setResponseStatus(
    event,
    410,
    'Legacy upload path removed'
  );
  // 剥离查询字符串以规范化回显的废弃请求路径，未命中原路径前缀时按路由参数拼装。
  const rawPath = (event.node.req.originalUrl || event.node.req.url || '').split('?', 1)[0] ?? '';
  const requestedPath = rawPath.startsWith('/upload/')
    ? rawPath
    : `/upload/${getRouterParam(event, 'segments') || ''}`;

  return {
    code: 410,
    message:
      'Legacy /upload path removed. Public files are served from /storage.',
    data: {
      requested_path: requestedPath,
      storage_base: '/storage'
    },
    meta: null
  };
});
