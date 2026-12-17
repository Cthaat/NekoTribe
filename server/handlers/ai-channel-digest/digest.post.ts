// B23 草案期频道消息 AI 摘要路由处理器（POST /api/v2/ai/chat/channels/:id/digest）。
// 职责：强制禁缓存、校验功能开关后将请求委托给 `digestChannel` 执行审批与推理编排，
// 并将异常按 B23 HTTP 规范统一格式化输出（客户端已断开时静默跳过写回）。
import { defineEventHandler, setResponseHeader } from 'h3';
import { digestChannel } from '~/server/services/ai/channel-digest';
import { sendB23Error } from '~/server/utils/b23-http';
import { channelDigestDraftEnabled, channelDigestDraftPath } from '~/server/utils/translation-draft';
import { v2NotFound } from '~/server/utils/v2';

export default defineEventHandler(async event => {
  // 摘要内容依赖调用者频道成员身份与私有对话上下文，严禁任何代理或浏览器缓存
  setResponseHeader(event, 'Cache-Control', 'private, no-store');
  try {
    // 运行时特性开关关闭时统一伪装为 404，避免暴露草案端点
    if (!channelDigestDraftEnabled()) v2NotFound();
    return await digestChannel(event);
  } catch (error) {
    // 客户端主动断开会触发下游 Abort 异常，此时响应流已关闭，直接返回避免二次写入报错
    if (event.node.res.destroyed || event.node.res.writableEnded) return;
    return sendB23Error(event, channelDigestDraftPath, error);
  }
});
