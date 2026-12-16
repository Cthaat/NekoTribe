// Nitro HTTP 请求/响应结构化日志与延迟指标插件（前缀 03-）。
// 在请求进入时初始化 request_id 日志上下文并记录入站事件；通过劫持原生 res.writeHead 精确捕获最终响应头发送时刻，
// 记录毫秒耗时并上报 Prometheus HTTP 观测指标（对 B2.3 路由使用归一化模板路径并脱敏省略客户端标识）。
import type { OutgoingHttpHeader, OutgoingHttpHeaders } from 'node:http';
import {
  createRequestLogContext,
  logInfo
} from '~/server/utils/logging';
import { observeHttp } from '~/server/utils/observability';
import { b23RequestTemplate } from '~/server/utils/translation-draft';

export default defineNitroPlugin(nitroApp => {
  nitroApp.hooks.hook('request', event => {
    const context = createRequestLogContext(event);
    // B2.3 端点归并为模板路径，防止路径中的业务 ID 造成日志隐私泄露或高基数膨胀。
    const template = b23RequestTemplate(context.method, context.path);
    const path = template ?? context.path;
    const startedAt = performance.now();
    const response = event.node.res;
    const writeHead = response.writeHead;
    // 包装 writeHead 拦截响应头写出：仅在正式状态码（>=200 或 101 协议升级）时触发一次采集并还原原方法，跳过 100/103 等中间提示帧。
    response.writeHead = function (...args: [number, (OutgoingHttpHeaders | OutgoingHttpHeader[] | string)?, (OutgoingHttpHeaders | OutgoingHttpHeader[])?]) {
      const result = Reflect.apply(writeHead, response, args) as typeof response;
      if (response.statusCode >= 200 || response.statusCode === 101) {
        response.writeHead = writeHead;
        const elapsed = performance.now() - startedAt;
        // 排除 /metrics 自身抓取请求，避免监控拉取污染业务 HTTP 统计。
        if (!/^\/metrics\/*$/.test(context.path)) observeHttp(context.method, response.statusCode, elapsed / 1000);
        logInfo('http:response', {
          request_id: context.requestId,
          method: context.method,
          path,
          statusCode: response.statusCode,
          durationMs: Math.floor(elapsed)
        });
      }
      return result;
    };
    // B2.3 端点不记录 IP/UA/client 等客户端指纹信息，其余请求输出完整入站元数据。
    logInfo('http:request', {
      request_id: context.requestId,
      method: context.method,
      path,
      ...(template ? {} : { ip: context.ip, userAgent: context.userAgent, client: context.client })
    });
  });
});
