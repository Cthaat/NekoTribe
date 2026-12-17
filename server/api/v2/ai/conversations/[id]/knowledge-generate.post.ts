// POST /api/v2/ai/conversations/:id/knowledge-generate 知识检索对话 AI 生成接口：
// 支持 JSON 与 SSE 双模式响应，禁用缓存并校验登录态；
// 解析受限知识检索参数后调用 `generateKnowledgeConversation`，区分“证据不足”与“成功生成”两种结果返回，
// 并将配额超限、序号冲突、上下文超限/无效及检索/引用/推理服务异常分别映射为对应 HTTP 状态码。

import { defineAiGenerationHandler } from '~/server/services/ai/stream-response';
import {createError,setResponseHeader} from 'h3';
import {safeV2Action} from '~/server/utils/auth-entry-errors';
import {AiQuotaError,throwAiQuotaResponse} from '~/server/utils/ai-model-quota';
import {v2Auth,v2BadRequest,v2Conflict,v2Ok,v2RouterParam} from '~/server/utils/v2';
import {generateKnowledgeConversation,KnowledgeConversationError} from '~/server/services/ai/knowledge-conversation-service';
import {KnowledgeServiceError} from '~/server/services/ai/knowledge-service';
import {KnowledgeCitationError} from '~/server/services/ai/knowledge-citations';
import {KnowledgeTurnError} from '~/server/services/ai/knowledge-turn';
import {readKnowledgeSearchBody} from '~/server/services/ai/knowledge-search-body';

/** 处理知识检索对话生成请求：负责断连中止、参数解析、结果态封装与细粒度异常映射。 */
export default defineAiGenerationHandler(async event=>{
  setResponseHeader(event,'Cache-Control','private, no-store');
  return safeV2Action(async()=>{
    v2Auth(event);
    // 注册请求中止监听，确保客户端断开后立即终止检索与模型生成
    const controller=new AbortController();const cancel=()=>controller.abort();
    event.node?.req?.once('aborted',cancel);event.node?.res?.once('close',cancel);
    if(event.node?.req?.aborted || event.node?.res?.destroyed) cancel();
    try {
      // 受限读取并校验检索短语、技能 ID 与预期消息序号
      let input: Awaited<ReturnType<typeof readKnowledgeSearchBody>>;
      try {input=await readKnowledgeSearchBody(event.node.req);} catch {v2BadRequest('知识检索参数错误');}
      const result=await generateKnowledgeConversation(event,v2RouterParam(event,'id'),undefined,controller.signal,input.phrase,input.skillId,input.expectedSequence);
      // 下游返回含 `message` 占位字段的对象表示检索证据不足，否则返回已生成的消息记录
      return 'message' in result ? v2Ok({status:'insufficient_evidence',message:null}) : v2Ok({status:'generated',message:result});
    } catch(error) {
      if(error instanceof AiQuotaError) throwAiQuotaResponse(event,error);
      // 乐观锁序号冲突，提示客户端同步最新会话历史
      if(error instanceof KnowledgeConversationError && error.code==='SEQUENCE_CONFLICT') v2Conflict('会话已变更，请刷新历史');
      // 会话或检索上下文无效/超长时按 400 参数错误反馈
      if(error instanceof KnowledgeConversationError && error.code==='INVALID_CONTEXT') v2BadRequest('知识会话上下文不可用');
      if(error instanceof KnowledgeServiceError && (error.code==='CONTEXT_TOO_LARGE' || error.code==='INVALID_CONTEXT')) v2BadRequest('知识会话上下文不可用');
      // 其余知识检索、引用校验、轮次或技能配置异常统一降级为 50301
      if(error instanceof KnowledgeConversationError || error instanceof KnowledgeServiceError || error instanceof KnowledgeCitationError || error instanceof KnowledgeTurnError ||
        (error instanceof Error && ['SKILL_UNAVAILABLE','SKILL_CONFIG_UNAVAILABLE'].includes(error.message))) {
        throw createError({statusCode:503,statusMessage:'Service temporarily unavailable',data:{code:50301,message:'服务暂不可用，请稍后重试。',data:null,meta:null}});
      }
      throw error;
    } finally {event.node?.req?.off('aborted',cancel);event.node?.res?.off('close',cancel);}
  });
});
