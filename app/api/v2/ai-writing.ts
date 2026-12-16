// AI 写作助手会话客户端：封装写作会话 CRUD、用户消息追加、流式生成以及通用的消息分页校验函数 readAiMessagePage
// （该函数同时被 ai-knowledge.ts 复用以读取知识问答会话历史）。
import { v2RequestData } from './client';
import { getAiAvailability } from './ai-availability';
import { validateAssistantReceipt, validateUserReceipt } from '../../services/ai-writing-controller';
import type { WritingApi, WritingConversation, WritingMessage, WritingPage } from '@/services/ai-writing-controller';

const base='/api/v2/ai/conversations';
const path=(id:string)=>`${base}/${encodeURIComponent(id)}`;

// 分页拉取 AI 会话消息（单页上限 50 条）：支持正向 after_sequence 与反向 before_sequence 游标，
// 并逐条校验会话归属、消息 ID 去重、安全序号边界及角色合法性
export async function readAiMessagePage(
  id: string, after: number, signal?: AbortSignal, before?: number, headers?: Record<string,string>
): Promise<WritingMessage[]> {
  const page = await v2RequestData<unknown,undefined,{after_sequence?:number;before_sequence?:number;limit:number}>(
    `${path(id)}/messages`, {
      signal, ...(headers ? {headers} : {}), query: before === undefined ? {after_sequence:after,limit:50} : {before_sequence:before,limit:50}
    });
  if (!Array.isArray(page) || page.length > 50) throw Error('invalid message page');
  const messageIds = new Set<string>();
  for (const message of page) {
    const row = message as Partial<WritingMessage & { conversation_id: string }> | null;
    if (!row || row.conversation_id !== id || typeof row.message_id !== 'string' ||
        !row.message_id || messageIds.has(row.message_id) ||
        typeof row.sequence_no !== 'number' || !Number.isSafeInteger(row.sequence_no) ||
        row.sequence_no < 1 || row.sequence_no > 9_999_999_999 ||
        (row.role !== 'assistant' && row.role !== 'user') ||
        typeof row.content !== 'string') throw Error('invalid history message');
    messageIds.add(row.message_id);
  }
  return page;
}

// 写作助手 WritingApi 契约实现，对接 ai-writing-controller 状态机
export const writingApi: WritingApi = {
  availability: getAiAvailability,
  create: (signal,title) => v2RequestData<WritingConversation,{purpose:string;title?:string}>(base,{signal,method:'POST',body:{purpose:'writing',...(title ? {title} : {})}}),
  read: (id,signal) => v2RequestData<WritingConversation>(path(id),{signal}),
  append: async (id,content,signal) => validateUserReceipt(
    await v2RequestData<unknown,{content:string}>(`${path(id)}/messages`,{signal,method:'POST',body:{content}}), id),
  // 触发写作草稿生成：按需指定 writing-draft 技能与期望序号，并校验返回的助手消息回执
  generate: async (id,_phrase,signal,selectSkill,expectedSequence,onDelta) => {
    const result = await v2RequestData<unknown,{skill_id?:'writing-draft';expected_sequence?:number}>(
      `${path(id)}/generate`,{signal,method:'POST',...(selectSkill || expectedSequence !== undefined ? {body:{
        ...(selectSkill ? {skill_id:'writing-draft'} : {}),
        ...(expectedSequence !== undefined ? {expected_sequence:expectedSequence} : {})
      }} : {}), ...(onDelta ? {onDelta} : {})});
    validateAssistantReceipt(result, id, expectedSequence);
    return result;
  },
  messages: readAiMessagePage,
  list: (after,signal) => v2RequestData<WritingPage,undefined,{after_id?:string;limit:number;purpose:string}>(base,{signal,query:{...(after ? {after_id:after}:{}),limit:50,purpose:'writing'}}),
  remove: (id,signal) => v2RequestData<null>(path(id),{signal,method:'DELETE'})
};
