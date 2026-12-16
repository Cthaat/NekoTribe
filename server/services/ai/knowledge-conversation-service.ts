// 知识库多轮会话问答编排服务。
// 在短生命周期数据库连接内读取会话历史与技能配置，释放连接后委派 `generateKnowledgeReply`
// 执行检索与模型推理，最后再次开启短连接以乐观序号与引用一致性校验将助手回答落库。

import { groupDocsDraftEnabled } from '../../utils/translation-draft';
import type {H3Event} from 'h3';
import type oracledb from 'oracledb';
import {v2Auth,v2Connection,v2ServerError} from '~/server/utils/v2';
import {appendKnowledgeAssistantMessage,knowledgeFilter,listRecentConversationMessages,readConversation} from './conversation-store';
import {generateKnowledgeReply} from './knowledge-service';
import {selectConfiguredConversationSkill} from './skill-conversation';
import {AiRunAudit} from './run-audit';

/** 知识库会话问答编排层的受控错误（上下文非法、请求取消、序号冲突）。 */
export class KnowledgeConversationError extends Error {
  constructor(readonly code:'INVALID_CONTEXT'|'CANCELLED'|'SEQUENCE_CONFLICT') {super(code);this.name='KnowledgeConversationError';}
}

/** 借用单次数据库连接执行短操作并在 finally 中强制关闭，连接异常统一上报 500。 */
async function withConnection<T>(event:H3Event,action:(connection:oracledb.Connection)=>Promise<T>):Promise<T> {
  let connection:oracledb.Connection;
  try {connection=await v2Connection(event);} catch {v2ServerError();}
  try {return await action(connection);} finally {try {await connection.close();} catch {v2ServerError();}}
}

/** 检查外部 AbortSignal，若客户端已中止则抛出标准 `CANCELLED` 领域错误。 */
const checkCancelled=(signal?:AbortSignal)=>{if(signal?.aborted) throw new KnowledgeConversationError('CANCELLED');};

/** Internal path; authorization occurs in each store operation and no DB connection is held for inference. */
// 执行知识库会话的一轮问答生成并持久化：预读历史 -> 校验末尾用户消息与序号 -> 推理生成 -> 事务写库与审计收口。
export async function generateKnowledgeConversation(event:H3Event,id:string,configuration?:string,signal?:AbortSignal,searchPhrase?:string,skillId:'knowledge-answer'|null=null,expectedSequence?:number) {
  const actor=v2Auth(event);checkCancelled(signal);
  // 1. 短连接读取会话元数据、最近历史窗口及当前技能配置代次。
  const context=await withConnection(event,async connection=>{
    if (groupDocsDraftEnabled()) await connection.execute('SET TRANSACTION READ ONLY');
    const conversation=await readConversation(event,connection,id);
    const messages=await listRecentConversationMessages(event,connection,id);
    if(conversation.purpose!=='knowledge') throw new KnowledgeConversationError('INVALID_CONTEXT');
    const selected=await selectConfiguredConversationSkill(event,connection,{ownerUserId:actor.userId,purpose:conversation.purpose,groupId:conversation.group_id,knowledgeScope:conversation.knowledge_scope},skillId);
    return {conversation,messages,skillGeneration:selected.configGeneration};
  });
  // 2. 校验历史消息单调递增、末尾必须为当前用户问题，且与调用方乐观序号一致。
  if(context.conversation.purpose!=='knowledge' || !Array.isArray(context.messages) || context.messages.length>50) throw new KnowledgeConversationError('INVALID_CONTEXT');
  let previous=0;
  for(const message of context.messages) {
    if(!Number.isSafeInteger(message.sequence_no) || message.sequence_no<=previous || !['user','assistant'].includes(message.role) || typeof message.content!=='string' || !message.content) throw new KnowledgeConversationError('INVALID_CONTEXT');
    previous=message.sequence_no;
  }
  const last=context.messages.at(-1);
  if(expectedSequence !== undefined && (last?.sequence_no !== expectedSequence || last.role !== 'user')) throw new KnowledgeConversationError('SEQUENCE_CONFLICT');
  if(!last || last.role!=='user') throw new KnowledgeConversationError('INVALID_CONTEXT');
  const audit=new AiRunAudit(event,'knowledge_answer',context.skillGeneration,skillId ? 'explicit' : 'purpose-default');
  try {
    checkCancelled(signal);
    // 3. 在不持有数据库连接的情况下完成知识检索、证据水合与模型回答生成。
    const result=await generateKnowledgeReply(event,last.content,configuration,signal,searchPhrase,context.messages,audit,knowledgeFilter(context.conversation));
    checkCancelled(signal);
    const answer=result.answer;
    // 检索证据不足时不写入空助手消息，标记审计状态后返回 null。
    if(answer===null) {
      audit.finish('insufficient_evidence');
      return {message:null};
    }
    // 4. 重新借用数据库连接，将答案连同引用、上下文快照及审批复核回调一并写入写事务。
    audit.stage='persist';
    const saved=await withConnection(event,connection=>appendKnowledgeAssistantMessage(event,connection,id,{
      answer,sources:result.sources,...(result.dependencies ? {dependencies:result.dependencies} : {}),...(result.contextSources?.length ? {contextSources:result.contextSources}:{}),...(result.contextSnapshot ? {contextSnapshot:result.contextSnapshot}:{}),expectedSequence:last.sequence_no,modelId:result.modelId,configRevision:result.configRevision,skillGeneration:context.skillGeneration,
      ...(result.modelVersion !== undefined ? {modelVersion:result.modelVersion} : {}),
      signal,...(result.checkApproval ? {checkApproval:result.checkApproval} : {})
    }));
    audit.finish('generated');
    return saved;
  } catch (error) {
    audit.fail(error,signal);
    // 将底层中止原因统一收敛为受控 `CANCELLED` 错误供上层 HTTP 处理器识别。
    if(signal?.aborted && error===signal.reason) throw new KnowledgeConversationError('CANCELLED');
    throw error;
  }
}
