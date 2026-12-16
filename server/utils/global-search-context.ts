/**
 * 全局搜索请求隐式签名上下文工具。
 * 使用 `WeakMap<H3Event, Buffer>` 隔离存放由 Nitro 插件绑定的搜索签名密钥，
 * 确保密钥不会暴露在 `event.context`、结构化日志或转发给内部子请求的上下文中；
 * 同时供 `api-cache.ts` 识别全局搜索内部请求并跳过通用响应缓存。
 */
import { createError, type H3Event } from 'h3';

// Bound only by the opt-in Nitro plugin. Keep the signing key out of request
// context, logs and context forwarded to internal subrequests.
/** 随 H3Event 生命周期自动回收的搜索签名密钥弱引用表 */
const keys = new WeakMap<H3Event, Buffer>();

/** 为指定 H3 请求事件绑定搜索游标/内部调用签名密钥 */
export function bindSearchRequest(event: H3Event, key: Buffer) { keys.set(event, key); }
/** 读取与请求事件关联的搜索签名密钥；未绑定（非全局搜索请求）时返回 `undefined` */
export function searchRequestKey(event: H3Event) { return keys.get(event); }

/** 构造全局搜索服务降级不可用时的标准 v2 503（业务码 50301）错误 */
export function searchUnavailable() {
  const message = '搜索服务暂不可用';
  return createError({ statusCode: 503, message, data: { code: 50301, message, data: null, meta: null } });
}
