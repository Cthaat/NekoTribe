// Nitro 全局错误观测钩子插件（前缀 04-）。
// 监听 Nitro error 事件，提取关联的请求上下文与状态码，将 B2.3 路径归一为脱敏模板后按严重度分级记录：
// 5xx 异常和所有 /api/ 路由错误写入 http:error，其余页面级非 5xx 错误（如静态资源 404）降级为 http:ignored-error 告警。
import type { H3Event } from 'h3';
import {
  getRequestLogContext,
  logError,
  logWarn,
  serializeLogError
} from '~/server/utils/logging';
import { b23RequestTemplate } from '~/server/utils/translation-draft';

// 判断该异常是否需要以 error 级别告警：所有服务端 5xx 错误以及任意 /api/ 路径错误均需记录。
function shouldLogError(
  path: string,
  statusCode: number
): boolean {
  if (statusCode >= 500) {
    return true;
  }

  return path.startsWith('/api/');
}

// 兼容 Nitro error 钩子的两种上下文传入形态（包装对象 { event } 或直接的 H3Event），安全提取 H3Event。
function errorEvent(input: unknown): H3Event | undefined {
  const candidate = input as {
    event?: H3Event;
    node?: H3Event['node'];
    context?: H3Event['context'];
  };

  if (candidate?.event) {
    return candidate.event;
  }

  if (candidate?.node && candidate.context) {
    return input as H3Event;
  }

  return undefined;
}

// 注册全局 error 钩子，输出脱敏后的结构化错误摘要（仅记录错误类名与状态码，不泄露堆栈或敏感入参）。
export default defineNitroPlugin(nitroApp => {
  nitroApp.hooks.hook('error', (error, errorContext) => {
    const event = errorEvent(errorContext);
    const context = getRequestLogContext(event);
    const serialized = serializeLogError(error);
    const statusCode = serialized.statusCode ?? 500;
    const requestPath = context?.path ?? event?.path.split('?', 1)[0] ?? 'unknown';
    const path = b23RequestTemplate(context?.method ?? event?.node.req.method ?? '', requestPath) ?? requestPath;
    const payload = {
      request_id: context?.requestId ?? 'unknown',
      method:
        context?.method ??
        event?.node.req.method ??
        'UNKNOWN',
      path,
      statusCode,
      errorName: serialized.name
    };

    if (!shouldLogError(path, statusCode)) {
      logWarn('http:ignored-error', payload);
      return;
    }

    logError('http:error', payload);
  });
});
