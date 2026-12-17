// POST /api/v2/ai/conversations/:id/group-generate 群运营草稿 AI 生成接口：
// 经 `defineAiGenerationHandler` 支持 JSON 与 SSE 双模式输出，禁用缓存并要求登录态；
// 读取受限请求体经 `parseGroupDraftRequest` 解析后委托 `generateGroupDraft` 生成，
// 监听连接断开联动中止上游调用，并统一收敛配额、权限及服务不可用错误。

import { defineAiGenerationHandler } from '~/server/services/ai/stream-response';
import { createError, setResponseHeader } from 'h3';
import { generateGroupDraft, GroupDraftUnavailable, parseGroupDraftRequest } from '~/server/services/ai/group-draft';
import { readBoundedAiBody } from '~/server/services/ai/knowledge-search-body';
import { safeV2Action } from '~/server/utils/auth-entry-errors';
import { AiQuotaError, throwAiQuotaResponse } from '~/server/utils/ai-model-quota';
import { v2Auth, v2BadRequest, v2Forbidden, v2Ok, v2RouterParam } from '~/server/utils/v2';

/** 处理群运营草稿生成请求：负责请求体边界读取、断连取消信号与异常状态码映射。 */
export default defineAiGenerationHandler(event => {
  setResponseHeader(event, 'Cache-Control', 'private, no-store');
  return safeV2Action(async () => {
    v2Auth(event);
    // 监听客户端连接中断，向群草稿生成服务传播中止信号
    const controller = new AbortController();
    const cancel = () => controller.abort();
    const {req, res} = event.node;
    req.once('aborted', cancel);
    res.once('close', cancel);
    if (req.aborted || res.destroyed) cancel();
    try {
      // 限制请求体大小防止内存放大，读取失败统一归为 400 参数错误
      let bytes: Buffer;
      try { bytes = await readBoundedAiBody(req); }
      catch { v2BadRequest('群运营草稿参数错误'); }
      const request = parseGroupDraftRequest(bytes);
      return v2Ok(await generateGroupDraft(event, v2RouterParam(event, 'id'), request, controller.signal));
    } catch (error) {
      if (error instanceof AiQuotaError) throwAiQuotaResponse(event, error);
      // 主动中止、草稿服务不可用或技能未配置时降级为 50301
      if (controller.signal.aborted || error instanceof GroupDraftUnavailable ||
          (error instanceof Error && ['SKILL_UNAVAILABLE','SKILL_CONFIG_UNAVAILABLE'].includes(error.message))) {
        throw createError({statusCode:503,statusMessage:'Service temporarily unavailable',
          data:{code:50301,message:'服务暂不可用，请稍后重试。',data:null,meta:null}});
      }
      // 下游返回 403（如非群管理员）时收敛为标准无权限响应
      if (typeof error === 'object' && error !== null && 'statusCode' in error && error.statusCode === 403) {
        v2Forbidden();
      }
      throw error;
    } finally {
      req.off('aborted', cancel);
      res.off('close', cancel);
    }
  });
});
