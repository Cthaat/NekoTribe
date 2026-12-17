// POST /api/v2/ai/conversations/:id/moderation-generate 内容审核建议 AI 生成接口：
// 通过 `defineAiGenerationHandler` 支持 JSON 与 SSE 流式响应，禁用缓存并要求登录态；
// 读取受限请求体经 `parseModerationRequest` 解析后调用 `generateModerationAdvice`，
// 绑定客户端断连取消信号，并将配额超限、条款权威源/技能不可用与 403 越权错误转换为标准 v2 响应。

import { defineAiGenerationHandler } from '~/server/services/ai/stream-response';
import { createError, setResponseHeader } from 'h3';
import { generateModerationAdvice } from '~/server/services/ai/moderation-advice';
import { ModerationAdviceUnavailable, parseModerationRequest } from '~/server/services/ai/moderation-advice-record';
import { readBoundedAiBody } from '~/server/services/ai/knowledge-search-body';
import { safeV2Action } from '~/server/utils/auth-entry-errors';
import { AiQuotaError, throwAiQuotaResponse } from '~/server/utils/ai-model-quota';
import { v2Auth, v2BadRequest, v2Forbidden, v2Ok, v2RouterParam } from '~/server/utils/v2';

/** 处理审核建议生成请求：串联断连中止、参数边界解析与下游异常状态码映射。 */
export default defineAiGenerationHandler(event=>{
  setResponseHeader(event,'Cache-Control','private, no-store');
  return safeV2Action(async()=>{
    v2Auth(event);
    // 将 HTTP 连接断开映射为 AbortSignal，及时终止正在进行的审核推理
    const controller = new AbortController();
    const cancel = () => controller.abort();
    const { req, res } = event.node;
    req.once('aborted',cancel);
    res.once('close',cancel);
    if (req.aborted || res.destroyed) cancel();
    try {
      // 受限读取请求体，防止超大输入导致内存压力
      let bytes:Buffer;
      try { bytes = await readBoundedAiBody(req); }
      catch { v2BadRequest('审核建议参数错误'); }
      return v2Ok(await generateModerationAdvice(event,v2RouterParam(event,'id'),parseModerationRequest(bytes),controller.signal));
    } catch(error) {
      if (error instanceof AiQuotaError) throwAiQuotaResponse(event,error);
      // 客户端中止、审核建议服务异常、技能配置或社区条款权威源不可用均降级为 50301
      if (controller.signal.aborted || error instanceof ModerationAdviceUnavailable ||
          (error instanceof Error && ['SKILL_UNAVAILABLE','SKILL_CONFIG_UNAVAILABLE','TERMS_AUTHORITY_UNAVAILABLE'].includes(error.message))) {
        throw createError({statusCode:503,statusMessage:'Service temporarily unavailable',
          data:{code:50301,message:'服务暂不可用，请稍后重试。',data:null,meta:null}});
      }
      // 下游校验非审核员抛出 403 时统一转为标准无权限响应
      if (typeof error === 'object' && error !== null && 'statusCode' in error && error.statusCode === 403) v2Forbidden();
      throw error;
    } finally {
      req.off('aborted',cancel);
      res.off('close',cancel);
    }
  });
});
