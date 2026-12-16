// 知识库助手历史消息的结构化编码与实时水合还原模块。
// 数据库仅持久化回答正文及带版本号的引用/依赖标识（v1 仅存 `sources`，v2 增存 `dependencies`），
// 读取历史时通过外部无缓存水合回调核验所有依赖来源仍未变更，防止过期或被删资料继续透出。

import type { IndexedSource, KnowledgeSource } from './knowledge-source';
import { parseKnowledgeAnswer, parseKnowledgeReference, referenceKey, sourceReference, validCitationLocation, wireKnowledgeReference, type RestoredCitation } from './knowledge-citations';
export type { RestoredCitation } from './knowledge-citations';

/** 历史知识消息格式损坏（`INVALID_HISTORY`）或依赖资料已变更/失效（`SOURCE_CHANGED`）时抛出的错误。 */
export class KnowledgeHistoryError extends Error {
  constructor(readonly code:'INVALID_HISTORY'|'SOURCE_CHANGED') {super(code);this.name='KnowledgeHistoryError';}
}
type KnowledgeMessage={answer:string;sources:IndexedSource[];dependencies?:IndexedSource[]};
const key=referenceKey;

/** 解析并校验 1..20 条去重引用数组，不允许同一 `kind:id` 重复出现。 */
function references(value:unknown):IndexedSource[] {
  if(!Array.isArray(value) || value.length<1 || value.length>20) throw new KnowledgeHistoryError('INVALID_HISTORY');
  const sources:IndexedSource[]=[];const seen=new Set<string>();
  for(const raw of value) {
    const source = parseKnowledgeReference(raw);
    if (!source) throw new KnowledgeHistoryError('INVALID_HISTORY');
    const identity = `${source.kind}:${source.id}`;
    if (seen.has(identity)) throw new KnowledgeHistoryError('INVALID_HISTORY');
    seen.add(identity);sources.push(source);
  }
  return sources;
}

/** 校验 v1/v2 持久化包装结构，确保 v2 下所有显式引用 `sources` 均为 `dependencies` 的子集。 */
function validate(value:unknown):KnowledgeMessage {
  if(!value || typeof value!=='object' || Array.isArray(value)) throw new KnowledgeHistoryError('INVALID_HISTORY');
  const body=value as Record<string,unknown>;
  if((body.version!==1 && body.version!==2) || Object.keys(body).length!==(body.version===1 ? 3 : 4) || typeof body.answer!=='string') throw new KnowledgeHistoryError('INVALID_HISTORY');
  const sources=references(body.sources);
  const dependencies=body.version===2 ? references(body.dependencies) : undefined;
  const allowed=dependencies ? new Set(dependencies.map(key)) : undefined;
  if(allowed && sources.some(source=>!allowed.has(key(source)))) throw new KnowledgeHistoryError('INVALID_HISTORY');
  try {
    const answer=parseKnowledgeAnswer(JSON.stringify({answer:body.answer,citations:sources.map(wireKnowledgeReference)}),sources);
    return {...answer,...(dependencies ? {dependencies} : {})};
  }
  catch {throw new KnowledgeHistoryError('INVALID_HISTORY');}
}

/** Stored content contains only the answer and versioned identifiers, never source text. */
// 将知识回答及其版本化引用封装为 v1/v2 JSON 字符串并校验不超过 64KB 字节上限。
export function encodeKnowledgeMessage(message:KnowledgeMessage):string {
  const version=message.dependencies ? 2 : 1;
  const wire = { version, answer:message.answer, sources:message.sources.map(wireKnowledgeReference),
    ...(message.dependencies ? {dependencies:message.dependencies.map(wireKnowledgeReference)} : {}) };
  validate(wire);
  const encoded=JSON.stringify(wire);
  if(Buffer.byteLength(encoded,'utf8')>65536) throw new KnowledgeHistoryError('INVALID_HISTORY');
  return encoded;
}

/** The caller must authenticate and supply a current, uncached source revalidation function. */
// 解码历史知识消息并实时水合全部必需依赖；若任一依赖缺失、版本变化或定位非法则抛出 `SOURCE_CHANGED`。
export async function restoreKnowledgeMessage(encoded:string,hydrate:(sources:IndexedSource[])=>Promise<KnowledgeSource[]>):Promise<KnowledgeMessage & {citations:RestoredCitation[];dependencyCitations?:RestoredCitation[]}> {
  if(typeof encoded!=='string' || Buffer.byteLength(encoded,'utf8')>65536) throw new KnowledgeHistoryError('INVALID_HISTORY');
  let raw:unknown;try {raw=JSON.parse(encoded);} catch {throw new KnowledgeHistoryError('INVALID_HISTORY');}
  const message=validate(raw);
  // v2 消息需验证完整 `dependencies` 集合，确保回答隐式参考过的所有背景资料均仍有效。
  const required=message.dependencies ?? message.sources;
  const rows=await hydrate(required.map(s=>({...s})));
  if(!Array.isArray(rows) || rows.length!==required.length) throw new KnowledgeHistoryError('SOURCE_CHANGED');
  const expected=new Set(required.map(key));const actual=new Map<string,RestoredCitation>();
  for(const row of rows) {
    const id=key(row);
    if(!expected.has(id) || actual.has(id)) throw new KnowledgeHistoryError('SOURCE_CHANGED');
    if(!validCitationLocation(row)) throw new KnowledgeHistoryError('SOURCE_CHANGED');
    actual.set(id,{
      ...sourceReference(row),
      ...(row.post_id === undefined ? {} : {post_id:row.post_id}),
      ...(row.group_id === undefined ? {} : {group_id:row.group_id}),
    });
  }
  return {...message,citations:message.sources.map(source=>actual.get(key(source))!),
    ...(message.dependencies ? {dependencyCitations:required.map(source=>actual.get(key(source))!)} : {})};
}
