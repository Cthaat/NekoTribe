/**
 * B23 接口族 HTTP 错误映射与统一响应发送工具。
 * 将业务与底层未知异常收敛为白名单状态码和固定安全文案，避免内部错误信息泄漏，
 * 并通过 `Cache-Control: private, no-store` 禁止中间代理缓存错误响应。
 */
import { isError, send, setResponseHeader, setResponseStatus, type H3Event } from 'h3';

/** B23 接口允许对外映射的状态码白名单及对应的 `[HTTP statusMessage, 中文业务提示]` */
const failures: Record<number, readonly [string, string]> = {
  400: ['Bad Request', '请求参数错误'],
  401: ['Unauthorized', '未认证或 token 无效'],
  403: ['Forbidden', '权限不足'],
  404: ['Not Found', '资源不存在'],
  409: ['Conflict', '来源已变更'],
  429: ['Too Many Requests', '请求过于频繁，请稍后再试'],
  500: ['Internal Server Error', '服务器内部错误'],
  503: ['Service Unavailable', '服务暂不可用，请稍后重试。']
};

/**
 * 将任意异常归一化为安全的状态码、状态短语与 v2 错误载荷（业务码遵循 `status * 100 + 1`）。
 * 仅信任白名单内的 H3Error 状态码，其余异常（含读取属性时抛错的驱动对象）一律回退至 500。
 */
export function b23Failure(error: unknown) {
  let status = 500;
  try {
    // 使用 Object.hasOwn 防止原型链属性被当作合法状态码命中
    if (isError(error) && Object.hasOwn(failures, error.statusCode)) status = error.statusCode;
  } catch { /* Driver-owned errors need not be plain records. */ }
  const [statusMessage, message] = failures[status] ?? failures[500]!;
  return { status, statusMessage, data: { code: status * 100 + 1, message, data: null, meta: null } };
}

/**
 * 向 H3 事件直接写回脱敏后的 B23 JSON 错误响应，同时声明禁止缓存。
 */
export function sendB23Error(event: H3Event, path: string, error: unknown) {
  const { status, statusMessage, data } = b23Failure(error);
  setResponseHeader(event, 'Cache-Control', 'private, no-store');
  setResponseStatus(event, status, statusMessage);
  return send(event, JSON.stringify({ error: true, url: path, statusCode: status, statusMessage,
    message: data.message, data }), 'application/json; charset=utf-8');
}
