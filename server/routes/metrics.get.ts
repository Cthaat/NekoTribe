// Prometheus 指标抓取端点（GET /metrics）。
// 禁止任何层级缓存，通过比对 METRICS_TOKEN 与单个非重复 Authorization 请求头鉴权后，
// 渲染并输出 HTTP、Oracle 连接池及 WebSocket 会话管理器的实时监控指标。
import { defineEventHandler, setResponseHeader, setResponseStatus } from 'h3';
import { metricsContentType, metricsStatus, renderMetrics } from '../utils/observability';
import { oraclePoolMetrics } from '../utils/oracle';
import { sessionManager } from '../utils/wsSession';

export default defineEventHandler(event => {
  setResponseHeader(event, 'Cache-Control', 'no-store');
  // 优先读取 Node headersDistinct 以检测多个重复 Authorization 头，防止请求头走私绕过校验。
  const authorization = event.node.req.headersDistinct?.authorization ?? event.node.req.headers.authorization;
  const status = event.method === 'GET' ? metricsStatus(process.env.METRICS_TOKEN,
    Array.isArray(authorization) && authorization.length === 1 ? authorization[0] : authorization) : 404;
  setResponseStatus(event, status);
  if (status !== 200) return '';
  setResponseHeader(event, 'Content-Type', metricsContentType);
  return renderMetrics(oraclePoolMetrics(), sessionManager.metrics());
});
