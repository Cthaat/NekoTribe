import { createError, type H3Event } from 'h3';

// Bound only by the opt-in Nitro plugin. Keep the signing key out of request
// context, logs and context forwarded to internal subrequests.
const keys = new WeakMap<H3Event, Buffer>();

export function bindSearchRequest(event: H3Event, key: Buffer) { keys.set(event, key); }
export function searchRequestKey(event: H3Event) { return keys.get(event); }

export function searchUnavailable() {
  const message = '搜索服务暂不可用';
  return createError({ statusCode: 503, message, data: { code: 50301, message, data: null, meta: null } });
}
