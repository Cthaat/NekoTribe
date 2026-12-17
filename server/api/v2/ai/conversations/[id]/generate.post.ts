// POST /api/v2/ai/conversations/:id/generate AI 写作助手回复生成接口：
// 通过 `defineAiGenerationHandler` 同时支持 JSON 与 SSE（`text/event-stream`）流式输出；
// 强制禁用缓存与登录鉴权，严格校验受限请求体，将客户端断连联动至 `AbortController`，
// 并将配额超限、序号冲突、上下文异常与技能/模型不可用错误映射为标准 v2 错误响应。

import { defineAiGenerationHandler } from '~/server/services/ai/stream-response';
import { createError, setResponseHeader } from 'h3';
import { safeV2Action } from '~/server/utils/auth-entry-errors';
import { AiQuotaError, throwAiQuotaResponse } from '~/server/utils/ai-model-quota';
import { v2Auth, v2BadRequest, v2Conflict, v2Ok, v2RouterParam } from '~/server/utils/v2';
import { generateWritingReply } from '~/server/services/ai/writing-service';
import { WritingTurnError } from '~/server/services/ai/writing-turn';
import { hasTooManyAiBodyMembers, isExpectedAiSequence, readBoundedAiBody } from '~/server/services/ai/knowledge-search-body';

/**
 * 读取并严格校验写作生成请求体（允许空请求体）：
 * 限制最大字节数与 JSON 成员数防 DoS，仅白名单放行 `skill_id`（固定为 `'writing-draft'`）
 * 与可选的乐观锁序号 `expected_sequence`，任意格式异常均统一抛出 400。
 */
async function readWritingRequest(event: Parameters<typeof v2Auth>[0]): Promise<{skillId: 'writing-draft' | null; expectedSequence?: number}> {
  try {
    const bytes = await readBoundedAiBody(event.node.req);
    // 允许不传请求体，此时采用默认写作配置（无指定技能与序号约束）
    if (bytes.length === 0) return {skillId:null};
    // 严格 UTF-8 解码，拒绝非法字节序列
    const raw = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    const body: unknown = JSON.parse(raw);
    if (body && typeof body === 'object' && !Array.isArray(body)) {
      const keys = Object.keys(body);
      // 仅允许白名单字段，并校验原始文本成员总数防止重复键绕过或载荷膨胀
      if (keys.some(key => key !== 'skill_id' && key !== 'expected_sequence') ||
          hasTooManyAiBodyMembers(raw, keys.length)) throw new Error();
      const entries = body as Record<string, unknown>;
      if (Object.hasOwn(entries,'skill_id') && entries.skill_id !== 'writing-draft') throw new Error();
      if (Object.hasOwn(entries,'expected_sequence')) {
        if (!isExpectedAiSequence(entries.expected_sequence)) throw new Error();
        return {skillId:entries.skill_id === 'writing-draft' ? entries.skill_id : null, expectedSequence:entries.expected_sequence};
      }
      return {skillId:entries.skill_id === 'writing-draft' ? entries.skill_id : null};
    }
  } catch { /* Invalid JSON and oversized input share the public error. */ }
  v2BadRequest('写作生成参数错误');
}

/** 处理写作回复生成请求：绑定连接中止信号并完成下游异常到 v2 HTTP 语义的转换。 */
export default defineAiGenerationHandler(async event => {
  setResponseHeader(event, 'Cache-Control', 'private, no-store');
  return safeV2Action(async () => {
    v2Auth(event);
    // 将 HTTP 请求中止或响应关闭事件桥接到 AbortController，及时取消上游推理请求
    const controller=new AbortController();
    const cancel=()=>controller.abort();
    event.node?.req?.once('aborted',cancel);
    event.node?.res?.once('close',cancel);
    // 处理监听器注册前连接已提前断开的竞态场景
    if(event.node?.req?.aborted || event.node?.res?.destroyed) cancel();
    try {
      const {skillId, expectedSequence} = await readWritingRequest(event);
      return v2Ok(await generateWritingReply(event,v2RouterParam(event,'id'),undefined,controller.signal,skillId,expectedSequence));
    } catch(error) {
      // 模型额度耗尽：透传标准限流/配额错误响应
      if (error instanceof AiQuotaError) throwAiQuotaResponse(event,error);
      // 乐观锁序号冲突：提示客户端刷新会话历史后重试
      if (error instanceof WritingTurnError && error.code === 'SEQUENCE_CONFLICT') v2Conflict('会话已变更，请刷新历史');
      // 写作轮次异常或技能配置缺失：上下文问题转 400，其余降级为 503 服务暂不可用
      if(error instanceof WritingTurnError || (error instanceof Error && ['SKILL_UNAVAILABLE','SKILL_CONFIG_UNAVAILABLE'].includes(error.message))) {
        if(error instanceof WritingTurnError && (error.code==='INVALID_CONTEXT' || error.code==='CONTEXT_TOO_LARGE')) v2BadRequest('写作会话上下文不可用');
        throw createError({statusCode:503,statusMessage:'Service temporarily unavailable',data:{code:50301,message:'服务暂不可用，请稍后重试。',data:null,meta:null}});
      }
      throw error;
    } finally {
      // 清理连接事件监听，避免长连接复用造成监听器泄漏
      event.node?.req?.off('aborted',cancel);
      event.node?.res?.off('close',cancel);
    }
  });
});
