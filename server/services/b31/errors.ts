import { createError } from 'h3';

export function b31Throw(statusCode: number, message: string, code = statusCode * 100 + 1): never {
  throw createError({
    statusCode,
    message,
    data: { code, message, data: null, meta: null }
  });
}

export function b31NotFound(message = '资源不存在'): never {
  return b31Throw(404, message, 40401);
}

export function b31Conflict(message = '资源冲突'): never {
  return b31Throw(409, message, 40901);
}

export function b31Gone(message = '资源已过期'): never {
  return b31Throw(410, message, 41001);
}

export function b31Unprocessable(message = '业务规则不允许'): never {
  return b31Throw(422, message, 42201);
}
