// v2 API 统一 503 服务暂不可用异常抛出工具：
// 当核心上游依赖（如 Oracle、Redis 或限流服务）故障时，向客户端返回符合 v2 信封契约的 50301 错误。
import { createError } from 'h3';

/**
 * 抛出 HTTP 503（业务码 50301）的标准 v2 错误响应，中断当前请求处理流程。
 */
export function v2ServiceUnavailable(): never {
  throw createError({
    statusCode: 503,
    statusMessage: 'Service temporarily unavailable',
    data: {code:50301,message:'服务暂不可用，请稍后重试。',data:null,meta:null},
  });
}
