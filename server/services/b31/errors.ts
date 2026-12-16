/**
 * B3.1 业务服务通用 HTTP 错误抛出工具集：
 * 将常见客户端业务状态码（404/409/410/422）封装为符合 V2 接口契约的 H3 错误响应体。
 */
import { createError } from 'h3';

/** 构造并抛出携带标准 V2 `data` 结构的 H3 异常，默认业务码按 `statusCode * 100 + 1` 生成。 */
export function b31Throw(statusCode: number, message: string, code = statusCode * 100 + 1): never {
  throw createError({
    statusCode,
    message,
    data: { code, message, data: null, meta: null }
  });
}

/** 抛出 40401 资源不存在错误。 */
export function b31NotFound(message = '资源不存在'): never {
  return b31Throw(404, message, 40401);
}

/** 抛出 40901 资源状态或并发冲突错误。 */
export function b31Conflict(message = '资源冲突'): never {
  return b31Throw(409, message, 40901);
}

/** 抛出 41001 资源已过期清理错误。 */
export function b31Gone(message = '资源已过期'): never {
  return b31Throw(410, message, 41001);
}

/** 抛出 42201 业务规则校验不通过错误。 */
export function b31Unprocessable(message = '业务规则不允许'): never {
  return b31Throw(422, message, 42201);
}
