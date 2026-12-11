import { isError, send, setResponseHeader, setResponseStatus, type H3Event } from 'h3';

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

export function b23Failure(error: unknown) {
  let status = 500;
  try {
    if (isError(error) && Object.hasOwn(failures, error.statusCode)) status = error.statusCode;
  } catch { /* Driver-owned errors need not be plain records. */ }
  const [statusMessage, message] = failures[status] ?? failures[500]!;
  return { status, statusMessage, data: { code: status * 100 + 1, message, data: null, meta: null } };
}

export function sendB23Error(event: H3Event, path: string, error: unknown) {
  const { status, statusMessage, data } = b23Failure(error);
  setResponseHeader(event, 'Cache-Control', 'private, no-store');
  setResponseStatus(event, status, statusMessage);
  return send(event, JSON.stringify({ error: true, url: path, statusCode: status, statusMessage,
    message: data.message, data }), 'application/json; charset=utf-8');
}
