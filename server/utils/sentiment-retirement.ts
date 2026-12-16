// 情感分析模块下线兼容处理器集合：
// 读取共享契约 `specifications/requirements/sentiment-retirement.json`，统一响应下线配置查询（200）、
// 已停用业务端点（410 Gone）及未知情感子路径（404），并禁止客户端与中间代理缓存响应。
import { defineEventHandler, setResponseHeader, setResponseStatus } from 'h3';
import contract from '../../specifications/requirements/sentiment-retirement.json';

/** 返回情感分析已下线的静态配置契约，告知前端关闭相关入口并禁止缓存。 */
export const retiredSentimentConfig = defineEventHandler(event => {
  setResponseHeader(event, 'Cache-Control', 'private, no-store');
  return { code: 200, message: contract.configMessage, data: contract.config, meta: null };
});

/** 响应已下线的情感分析业务接口，返回 HTTP 410 与业务码 41001 引导调用方停止调用。 */
export const retiredSentimentOperation = defineEventHandler(event => {
  setResponseHeader(event, 'Cache-Control', 'private, no-store');
  setResponseStatus(event, 410);
  return { code: 41001, message: contract.retiredMessage, data: null, meta: null };
});

/** 兜底处理情感分析命名空间下不存在的子路由，返回 HTTP 404 与业务码 40404。 */
export const unknownSentimentOperation = defineEventHandler(event => {
  setResponseHeader(event, 'Cache-Control', 'private, no-store');
  setResponseStatus(event, 404);
  return { code: 40404, message: 'API route not found', data: null, meta: null };
});
