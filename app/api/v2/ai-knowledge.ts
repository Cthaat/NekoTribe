import { v2RequestData } from './client';
import { getAiAvailability } from './ai-availability';
import { readAiMessagePage } from './ai-writing';
import { isB23SafeId } from '../../utils/b23-ai-reading';
import { validateAssistantReceipt, validateUserReceipt } from '../../services/ai-writing-controller';
import type { WritingApi, WritingConversation, WritingPage } from '@/services/ai-writing-controller';

const base='/api/v2/ai/conversations';
const path=(id:string)=>`${base}/${encodeURIComponent(id)}`;
export type KnowledgeScope = 'public' | 'personal' | 'group';

const documentHeaders = {'x-neko-knowledge-capability':'group-knowledge-doc-v1'};

function checkCitations(message: unknown, scope: KnowledgeScope, groupId?: number, documents = false) {
  if (!message || typeof message !== 'object' || !('citations' in message) || message.citations == null) return;
  if (!Array.isArray(message.citations)) throw Error('invalid knowledge citations');
  for (const source of message.citations as unknown[]) {
    if (!('role' in message) || message.role !== 'assistant' || !source ||
        typeof source !== 'object' || !('kind' in source)) throw Error('invalid knowledge citation');
    const groupSource = source.kind === 'group_knowledge_doc' ||
      source.kind === 'group_post' || source.kind === 'group_comment';
    if ((scope === 'group' && (!groupSource || !('group_id' in source) || source.group_id !== groupId)) ||
        (scope === 'personal' && source.kind !== 'post') ||
        (scope === 'public' && source.kind === 'group_knowledge_doc')) {
      throw Error('citation outside current scope');
    }
    if (source.kind === 'group_knowledge_doc' &&
        (!documents || !isB23SafeId(groupId) || Object.keys(source).length !== 5 ||
         !('doc_id' in source) || !isB23SafeId(source.doc_id) ||
         !('revision' in source) || !isB23SafeId(source.revision) ||
         !('version' in source) || typeof source.version !== 'string' ||
         source.version.length !== 64 || !/^[0-9a-f]{64}$/.test(source.version))) {
      throw Error('invalid group document citation');
    }
  }
}

function knowledgeMessages(scope: KnowledgeScope, groupId?: number, documents = false): WritingApi['messages'] {
  return async (id, after, signal, before) => {
    const page = await readAiMessagePage(id, after, signal, before, documents ? documentHeaders : undefined);
    for (const message of page) checkCitations(message, scope, groupId, documents);
    return page;
  };
}

function generateKnowledge(scope: KnowledgeScope, groupId?: number, documents = false): WritingApi['generate'] {
  return async (id,phrase,signal,selectSkill,expectedSequence,onDelta) => {
    const result = await v2RequestData<{status: string; message: unknown},{search_phrase?:string;skill_id?:'knowledge-answer';expected_sequence?:number}>(
      `${path(id)}/knowledge-generate`,{
        signal,...(documents ? {headers:documentHeaders} : {}),method:'POST',
        ...(phrase !== undefined || selectSkill || expectedSequence !== undefined ? {body:{
          ...(phrase !== undefined ? {search_phrase:phrase} : {}),
          ...(selectSkill ? {skill_id:'knowledge-answer'} : {}),
          ...(expectedSequence !== undefined ? {expected_sequence:expectedSequence} : {})
        }} : {}),
        ...(onDelta ? {onDelta} : {})
      });
    if (result?.status === 'generated') {
      validateAssistantReceipt(result.message, id, expectedSequence);
      checkCitations(result.message, scope, groupId, documents);
    }
    else if (result?.status !== 'insufficient_evidence' || result.message !== null) throw Error('invalid knowledge receipt');
    return result;
  };
}

export const knowledgeApi: WritingApi = {
  availability: getAiAvailability,
  create: (signal,title) => v2RequestData<WritingConversation,{purpose:string;title?:string}>(base,{signal,method:'POST',body:{purpose:'knowledge',...(title ? {title} : {})}}),
  read: (id,signal) => v2RequestData<WritingConversation>(path(id),{signal}),
  append: async (id,content,signal) => validateUserReceipt(
    await v2RequestData<unknown,{content:string}>(`${path(id)}/messages`,{signal,method:'POST',body:{content}}), id),
  generate: generateKnowledge('public'),
  messages: knowledgeMessages('public'),
  list: (after,signal) => v2RequestData<WritingPage,undefined,{after_id?:string;limit:number;purpose:string}>(base,{signal,query:{...(after ? {after_id:after}:{}),limit:50,purpose:'knowledge'}}),
  remove: (id,signal) => v2RequestData<null>(path(id),{signal,method:'DELETE'})
};

export function scopedKnowledgeApi(scope: KnowledgeScope, groupId?: number, documents = true): WritingApi {
  if (scope === 'group' && !isB23SafeId(groupId)) throw Error('invalid knowledge group');
  const selectedGroup = scope === 'group' ? groupId : undefined;
  const includeDocuments = scope === 'group' && documents;
  const belongs = (record: WritingConversation & {knowledge_scope?: KnowledgeScope; group_id?:number | null}) =>
    record.purpose === 'knowledge' && (record.knowledge_scope ?? 'public') === scope &&
    (record.group_id ?? undefined) === selectedGroup;
  const filter = { knowledge_scope: scope, ...(scope === 'group' && groupId !== undefined ? { group_id: groupId } : {}) };
  return {
    ...knowledgeApi,
    knowledgeGroupId: selectedGroup,
    generate: generateKnowledge(scope, selectedGroup, includeDocuments),
    messages: knowledgeMessages(scope, selectedGroup, includeDocuments),
    read: async (id, signal) => {
      const record = await v2RequestData<WritingConversation & {knowledge_scope?: KnowledgeScope; group_id?:number | null}>(path(id), {signal});
      if (!belongs(record)) {
        throw Object.assign(new Error('Conversation outside selected knowledge scope'), {statusCode:404});
      }
      return record;
    },
    create: (signal, title) => v2RequestData<WritingConversation, {purpose:'knowledge';knowledge_scope:KnowledgeScope;group_id?:number;title?:string}>(
      base, {signal,method:'POST',body:{purpose:'knowledge',...filter,...(title ? {title} : {})}}
    ),
    list: async (after, signal) => {
      const page = await v2RequestData<WritingPage, undefined, {purpose:'knowledge';knowledge_scope:KnowledgeScope;group_id?:number;limit:number;after_id?:string}>(
        base,{signal,query:{purpose:'knowledge',...filter,limit:50,...(after ? {after_id:after} : {})}}
      );
      if (!Array.isArray(page.items) || !page.items.every(belongs)) throw Error('history outside current scope');
      return page;
    }
  };
}
