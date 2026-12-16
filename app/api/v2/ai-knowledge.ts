// AI 知识问答客户端：复用 WritingApi 协议提供公开知识库与按作用域隔离（public/personal/group）的问答会话管理。
// 群组作用域下额外携带文档知识库能力协商头，并在读取会话时做作用域隔离校验。
import { v2RequestData } from './client';
import { getAiAvailability } from './ai-availability';
import { readAiMessagePage } from './ai-writing';
import { validateAssistantReceipt, validateUserReceipt } from '../../services/ai-writing-controller';
import type { WritingApi, WritingConversation, WritingPage } from '@/services/ai-writing-controller';

const base='/api/v2/ai/conversations';
const path=(id:string)=>`${base}/${encodeURIComponent(id)}`;
// 知识检索作用域：公开社区、个人资料或特定群组知识库
export type KnowledgeScope = 'public' | 'personal' | 'group';

// 向后端声明客户端支持解析群组知识文档引用格式
const documentHeaders = {'x-neko-knowledge-capability':'group-knowledge-doc-v1'};

// 构造知识问答生成函数：按需附带检索短语、显式技能 ID、期望序号与 SSE 回调，并校验生成/证据不足回执
function generateKnowledge(headers?: Record<string,string>): WritingApi['generate'] {
  return async (id,phrase,signal,selectSkill,expectedSequence,onDelta) => {
    const result = await v2RequestData<{status: string; message: unknown},{search_phrase?:string;skill_id?:'knowledge-answer';expected_sequence?:number}>(
      `${path(id)}/knowledge-generate`,{
        signal,...(headers ? {headers} : {}),method:'POST',
        ...(phrase !== undefined || selectSkill || expectedSequence !== undefined ? {body:{
          ...(phrase !== undefined ? {search_phrase:phrase} : {}),
          ...(selectSkill ? {skill_id:'knowledge-answer'} : {}),
          ...(expectedSequence !== undefined ? {expected_sequence:expectedSequence} : {})
        }} : {}),
        ...(onDelta ? {onDelta} : {})
      });
    // 仅接受已生成（通过助手消息回执校验）或证据不足且 message 为 null 两种合法终态
    if (result?.status === 'generated') validateAssistantReceipt(result.message, id, expectedSequence);
    else if (result?.status !== 'insufficient_evidence' || result.message !== null) throw Error('invalid knowledge receipt');
    return result;
  };
}

// 默认知识问答 API 实现（无显式 scope 过滤参数）
export const knowledgeApi: WritingApi = {
  availability: getAiAvailability,
  create: (signal,title) => v2RequestData<WritingConversation,{purpose:string;title?:string}>(base,{signal,method:'POST',body:{purpose:'knowledge',...(title ? {title} : {})}}),
  read: (id,signal) => v2RequestData<WritingConversation>(path(id),{signal}),
  append: async (id,content,signal) => validateUserReceipt(
    await v2RequestData<unknown,{content:string}>(`${path(id)}/messages`,{signal,method:'POST',body:{content}}), id),
  generate: generateKnowledge(),
  messages: readAiMessagePage,
  list: (after,signal) => v2RequestData<WritingPage,undefined,{after_id?:string;limit:number;purpose:string}>(base,{signal,query:{...(after ? {after_id:after}:{}),limit:50,purpose:'knowledge'}}),
  remove: (id,signal) => v2RequestData<null>(path(id),{signal,method:'DELETE'})
};

// 生成带作用域隔离的知识问答 API：在群组作用域下附加文档能力头，且读取单会话时拒绝跨作用域/跨群组记录
export function scopedKnowledgeApi(scope: KnowledgeScope, groupId?: number): WritingApi {
  const filter = { knowledge_scope: scope, ...(scope === 'group' && groupId !== undefined ? { group_id: groupId } : {}) };
  return {
    ...knowledgeApi,
    ...(scope === 'group' ? {
      generate: generateKnowledge(documentHeaders),
      messages: (id,after,signal,before) => readAiMessagePage(id,after,signal,before,documentHeaders)
    } : {}),
    read: async (id, signal) => {
      const record = await v2RequestData<WritingConversation & {knowledge_scope?: KnowledgeScope; group_id?:number | null}>(path(id), {signal});
      // 防止通过直接传入其他作用域或群组的会话 ID 越权展示，不匹配时按 404 处理
      if ((record.knowledge_scope ?? 'public') !== scope || (record.group_id ?? undefined) !== groupId) {
        throw Object.assign(new Error('Conversation outside selected knowledge scope'), {statusCode:404});
      }
      return record;
    },
    create: (signal, title) => v2RequestData<WritingConversation, {purpose:'knowledge';knowledge_scope:KnowledgeScope;group_id?:number;title?:string}>(
      base, {signal,method:'POST',body:{purpose:'knowledge',...filter,...(title ? {title} : {})}}
    ),
    list: (after, signal) => v2RequestData<WritingPage, undefined, {purpose:'knowledge';knowledge_scope:KnowledgeScope;group_id?:number;limit:number;after_id?:string}>(
      base,{signal,query:{purpose:'knowledge',...filter,limit:50,...(after ? {after_id:after} : {})}}
    )
  };
}
