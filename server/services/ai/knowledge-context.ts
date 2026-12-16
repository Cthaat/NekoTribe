// 知识库多轮对话上下文选择与裁剪模块。
// 以纯函数方式校验历史消息序号连续性与助手引用合法性，在字节与依赖来源数双重预算内
// 从最新轮次倒序挑选连续历史后缀，并提取去重后的上下文依赖引用供落库事务守卫校验。

import type { IndexedSource } from './knowledge-source';
import { isKnowledgeKind, sourceReference, validCitationLocation, type RestoredCitation } from './knowledge-citations';

/** 送入上下文选择器的单条历史消息（助手消息必须携带已还原引用）。 */
export type HistoryMessage = {sequence_no:number;role:string;content:string;citations?:RestoredCitation[]};
type ModelHistory = {role:'user'|'assistant';content:string};

/** 上下文结构非法或单条当前问题即超出字节预算时抛出的错误。 */
export class KnowledgeContextError extends Error {
  constructor(readonly code:'INVALID_CONTEXT'|'CONTEXT_TOO_LARGE') {super(code);this.name='KnowledgeContextError';}
}

/** Pure selection only: the caller must revalidate selected citations before delivery and commit. */
// 先全量验证历史窗口合法性，再从倒数第二条向前贪心纳入历史与依赖引用，遇冲突抛错、遇预算上限截断。
export function selectKnowledgeContext(messages:HistoryMessage[],maxBytes:number,maxSources=20):{question:string;history:ModelHistory[];sources:IndexedSource[]} {
  if (!Array.isArray(messages) || !messages.length || messages.length>50 || !Number.isSafeInteger(maxBytes) || maxBytes<0 || !Number.isInteger(maxSources) || maxSources<0 || maxSources>20) throw new KnowledgeContextError('INVALID_CONTEXT');
  // 1. 校验所有消息序号严格递增、文本有效，且助手消息必带合法无重引用、用户消息不得带引用。
  let previous=0;
  for (const message of messages) {
    if (!Number.isSafeInteger(message.sequence_no) || message.sequence_no<=previous || message.sequence_no>9999999999 ||
        (message.role!=='user' && message.role!=='assistant') || typeof message.content!=='string' || !message.content || !message.content.isWellFormed()) throw new KnowledgeContextError('INVALID_CONTEXT');
    previous=message.sequence_no;
    if (message.role==='assistant') {
      if (!Array.isArray(message.citations) || !message.citations.length || message.citations.length>20) throw new KnowledgeContextError('INVALID_CONTEXT');
      const seen=new Set<string>();
      for (const source of message.citations) {
        if (!source || !isKnowledgeKind(source.kind) || !Number.isSafeInteger(source.id) || source.id<1 || source.id>999999999999999 || !validCitationLocation(source) || typeof source.version!=='string' || !/^[0-9a-f]{64}$/.test(source.version)) throw new KnowledgeContextError('INVALID_CONTEXT');
        const key=`${source.kind}:${source.id}`;
        if(seen.has(key)) throw new KnowledgeContextError('INVALID_CONTEXT');
        seen.add(key);
      }
    } else if (message.citations !== undefined) throw new KnowledgeContextError('INVALID_CONTEXT');
  }
  // 2. 末尾消息必须为本轮用户提问，且仅提问本身不得超过 `maxBytes`。
  const last=messages[messages.length-1]!;
  if(last.role!=='user') throw new KnowledgeContextError('INVALID_CONTEXT');
  const question=last.content;
  const history:ModelHistory[]=[];
  const sources=new Map<string,IndexedSource>();
  const size=(items:ModelHistory[])=>Buffer.byteLength(JSON.stringify({question,history:items}),'utf8');
  if(size(history)>maxBytes) throw new KnowledgeContextError('CONTEXT_TOO_LARGE');
  // 3. 从最近一轮历史向前扫描，受字节预算与去重依赖源上限约束，保留连续最新后缀。
  for(let i=messages.length-2;i>=0;i--) {
    const message=messages[i]!;
    const next:ModelHistory[]=[{role:message.role as 'user'|'assistant',content:message.content},...history];
    if(size(next)>maxBytes) break;
    const refs=new Map(sources);
    for(const source of message.citations ?? []) {
      const key=`${source.kind}:${source.id}`,existing=refs.get(key);
      // 同一来源在不同历史轮次出现不同版本哈希，表明历史上下文已不一致，直接报错拒绝。
      if(existing && existing.version!==source.version) throw new KnowledgeContextError('INVALID_CONTEXT');
      refs.set(key,sourceReference(source));
    }
    if(refs.size>maxSources) break;
    history.unshift(next[0]!);
    sources.clear();for(const [key,value] of refs) sources.set(key,value);
  }
  return {question,history,sources:[...sources.values()]};
}
