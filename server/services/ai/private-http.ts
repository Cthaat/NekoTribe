/**
 * 私有 AI HTTP 路由包装器：统一为认证后的 AI 接口附加 V2 错误转换与禁止缓存策略，
 * 避免用户隐私数据或模型推理结果被浏览器或中间代理缓存。
 */
import { defineEventHandler, setResponseHeader } from 'h3';
import { safeAuthEntry } from '~/server/utils/auth-entry-errors';
import { defineV2Handler, type V2RouteHandler } from '~/server/utils/v2';

/**
 * 包装 `V2RouteHandler`，在每次请求进入前强制设置 `Cache-Control: private, no-store`，
 * 并通过 `safeAuthEntry` 与 `defineV2Handler` 标准化鉴权和响应封包。
 */
export function privateAiHandler<T>(handler: V2RouteHandler<T>) {
  const route = defineV2Handler(safeAuthEntry(handler));
  return defineEventHandler(event => {
    setResponseHeader(event, 'Cache-Control', 'private, no-store');
    return route(event);
  });
}
