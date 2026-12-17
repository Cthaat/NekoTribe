// B23 草案期帖子 AI 摘要路由处理器（POST /api/v2/ai/posts/:id/summarize）。
// 职责：根据客户端 `Accept` 头协商普通 JSON 或 SSE 流式响应；在 SSE 模式下按 5 秒间隔发送心跳保活，
// 防止长耗时模型推理触发网关超时，并在响应头发送前后分别采用标准 HTTP 错误或 SSE `failed` 事件收敛异常。
import { defineEventHandler, getHeader, setResponseHeader } from 'h3';
import { summarizePost } from '~/server/services/ai/post-summary';
import { b23Failure, sendB23Error } from '~/server/utils/b23-http';
import { postSummaryDraftEnabled, postSummaryDraftPath } from '~/server/utils/translation-draft';
import { v2NotFound } from '~/server/utils/v2';

/**
 * 解析 HTTP `Accept` 头部，判断客户端是否显式接受 `text/event-stream` 且权重 `q > 0`。
 * 未携带 `q` 参数时视为默认权重 1；若出现重复 `q`、非法小数格式或 `q=0` 则拒绝启用 SSE。
 */
function wantsSse(accept: string): boolean {
  return accept.split(',').some(item => {
    const [media, ...params] = item.split(';').map(part => part.trim());
    if (media?.toLowerCase() !== 'text/event-stream') return false;
    const quality = params.filter(value => /^q\s*=/i.test(value));
    if (!quality.length) return true;
    // 严格校验 RFC 9110 权重语法（最多 3 位小数且在 [0, 1] 范围内）
    const match = /^q\s*=\s*(0(?:\.[0-9]{0,3})?|1(?:\.0{0,3})?)$/i.exec(quality[0] ?? '');
    return quality.length === 1 && !!match && Number(match[1]) > 0;
  });
}

export default defineEventHandler(async event => {
  // 禁止缓存含用户权限校验上下文的 AI 摘要响应
  setResponseHeader(event, 'Cache-Control', 'private, no-store');
  const streamed = wantsSse(getHeader(event, 'Accept') ?? '');
  const response = event.node.res;
  let heartbeat: ReturnType<typeof setInterval> | undefined;
  // 延迟写入 SSE 响应头：确保推理开始前的鉴权/参数错误仍能以常规 HTTP 状态码返回
  const start = () => {
    if (response.headersSent) return;
    setResponseHeader(event, 'Content-Type', 'text/event-stream; charset=utf-8');
    // 关闭反向代理缓冲（如 Nginx），保证心跳与完成事件即时刷出
    setResponseHeader(event, 'X-Accel-Buffering', 'no');
  };
  // 注入给 `summarizePost` 的回调：在进入耗时推理阶段时启动 5 秒 SSE 注释心跳保活
  const beginHeartbeat = () => {
    if (!streamed) return;
    heartbeat = setInterval(() => {
      // 响应已断开或存在写背压时跳过本轮心跳，避免缓冲区无限堆积
      if (response.destroyed || response.writableEnded || response.writableNeedDrain) return;
      start();
      response.write(': heartbeat\n\n');
    }, 5000);
    // 解除定时器对事件循环的引用，避免阻止进程优雅退出
    heartbeat.unref();
  };
  try {
    if (!postSummaryDraftEnabled()) v2NotFound();
    const result = await summarizePost(event, beginHeartbeat);
    // 非 SSE 模式，或下游直接返回非 200 业务响应体（如 429 配额耗尽）时，直接走普通 JSON 返回
    if (!streamed || result.code !== 200) return result;
    if (!response.destroyed && !response.writableEnded) {
      start();
      response.end(`event: done\ndata: ${JSON.stringify(result)}\n\n`);
    }
  } catch (error) {
    if (response.destroyed || response.writableEnded) return;
    // 若尚未进入流式发送阶段，按标准 B23 HTTP 错误返回；否则通过 SSE `failed` 事件通知客户端
    if (!response.headersSent) return sendB23Error(event, postSummaryDraftPath, error);
    response.end(`event: failed\ndata: ${JSON.stringify(b23Failure(error).data)}\n\n`);
  } finally {
    // 无论成功、失败或客户端中断，均清理心跳定时器防止泄漏
    if (heartbeat) clearInterval(heartbeat);
  }
});
