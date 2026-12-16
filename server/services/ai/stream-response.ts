/**
 * AI 生成接口流式（SSE）/ 非流式双模式响应适配器：
 * 按请求头 `Accept` 协商是否启用 `text/event-stream`，并将文本增量推送回调挂载到 `event.context`，
 * 同时保证在首帧写出前的鉴权/参数错误仍走标准 HTTP 错误响应。
 */
import { defineEventHandler, setResponseHeader, type H3Error, type H3Event } from 'h3';
import type { AiDeltaListener } from './inference-transport';

/** 从当前请求上下文获取 SSE 增量回调监听器；非流式请求返回 `undefined`。 */
export function generationDeltas(event: H3Event): AiDeltaListener | undefined {
  return event.context?.aiGenerationDeltas;
}

/**
 * 包装 AI 生成处理函数，自动支持标准 JSON 响应与 SSE 流式响应两种消费模式。
 * SSE 模式下按顺序发出 `delta` 增量帧，结束时输出 `done` 帧或在已开流后输出 `failed` 帧。
 */
export function defineAiGenerationHandler<T>(generate: (event: H3Event) => Promise<T>) {
  return defineEventHandler(async event => {
    const accept = event.node?.req?.headers?.accept ?? '';
    // 解析 Accept 头：客户端声明接受 text/event-stream 且权重不为 q=0 时启用流式输出。
    const streamed = accept.split(',').some(value => {
      const [media, ...parameters] = value.split(';').map(item => item.trim());
      return media?.toLowerCase() === 'text/event-stream' && !parameters.includes('q=0');
    });
    if (!streamed) return generate(event);

    const response = event.node.res;
    let started = false;
    // 延迟设置 SSE 响应头（禁用缓存与 Nginx 代理缓冲），使开流前的错误仍可返回正常 HTTP 状态码。
    const start = () => {
      if (started) return;
      setResponseHeader(event, 'Content-Type', 'text/event-stream; charset=utf-8');
      setResponseHeader(event, 'Cache-Control', 'private, no-store');
      setResponseHeader(event, 'X-Accel-Buffering', 'no');
      started = true;
    };
    const frame = (kind: string, data: unknown) => `event: ${kind}\ndata: ${JSON.stringify(data)}\n\n`;
    // 注入背压感知的增量写入回调：底层连接销毁或写入失败时 reject，便于推理层及时中止。
    event.context.aiGenerationDeltas = (text: string) => new Promise<void>((resolve, reject) => {
      if (response.destroyed) {
        reject(new Error('AI stream closed'));
        return;
      }
      start();
      response.write(frame('delta', { text }), error => error ? reject(error) : resolve());
    });
    try {
      const result = await generate(event);
      if (!response.destroyed) {
        start();
        response.end(frame('done', result));
      }
    } catch (error) {
      // 若尚未发出任何 SSE 帧，直接重抛交由外层 H3/V2 错误处理器返回对应 HTTP 状态码。
      if (!started) throw error;
      if (!response.destroyed) {
        const data = (error as H3Error | null)?.data;
        response.end(frame('failed', data ?? { code: 50001, message: '服务器内部错误', data: null, meta: null }));
      }
    } finally {
      // 及时解除上下文回调引用，避免响应对象闭包滞留内存。
      delete event.context.aiGenerationDeltas;
    }
  });
}
