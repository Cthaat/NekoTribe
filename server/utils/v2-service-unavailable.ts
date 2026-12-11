import { createError } from 'h3';

export function v2ServiceUnavailable(): never {
  throw createError({
    statusCode: 503,
    statusMessage: 'Service temporarily unavailable',
    data: {code:50301,message:'服务暂不可用，请稍后重试。',data:null,meta:null},
  });
}
