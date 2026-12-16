// 知识库引用解析、格式转换与模型回答引用校验模块。
// 统一维护内部 `IndexedSource` 与对外 wire 格式（如 `group_knowledge_doc` 的 `doc_id`/`revision` 映射）的互转，
// 并在模型返回结构化答案后严格核对引用是否全部出自本轮已验证的来源集合且无重复。

import type { IndexedSource } from './knowledge-source';

/** 判断来源类型是否为群组帖子或群组评论。 */
export const isGroupKnowledgeKind = (kind: unknown): kind is 'group_post' | 'group_comment' =>
  kind === 'group_post' || kind === 'group_comment';

/** 判断来源类型是否属于受支持的全部知识库来源枚举。 */
export const isKnowledgeKind = (kind: unknown): kind is IndexedSource['kind'] =>
  kind === 'post' || kind === 'comment' || kind === 'terms' || kind === 'group_knowledge_doc' || isGroupKnowledgeKind(kind);

/** 从历史消息还原后附带跳转定位信息（`post_id`/`group_id`）的引用类型。 */
export type RestoredCitation = IndexedSource & {post_id?:number;group_id?:number};
const validId = (id: unknown): id is number =>
  typeof id === 'number' && Number.isSafeInteger(id) && id >= 1 && id <= 999_999_999_999_999;

/**
 * 解析外部/存储层传入的单条引用对象为内部 `IndexedSource`。
 * 严格限定字段数、`version` 为 64 位小写十六进制哈希，并对 `group_knowledge_doc` 与 `terms` 施加专属规则。
 */
export function parseKnowledgeReference(raw: unknown): IndexedSource | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const { kind, id, group_id, doc_id, revision, version } = raw as Record<string, unknown>;
  if (!isKnowledgeKind(kind) || typeof version !== 'string' || !/^[0-9a-f]{64}$/.test(version)) return null;
  if (kind === 'group_knowledge_doc') {
    return Object.keys(raw).length === 5 && validId(group_id) && validId(doc_id) && validId(revision)
      ? {kind, id:doc_id, group_id, revision, version} : null;
  }
  // 站务条款固定编号上限为 8，且普通来源只允许 kind/id/version 三个字段。
  return Object.keys(raw).length === 3 && validId(id) && (kind !== 'terms' || id <= 8) ? {kind,id,version} : null;
}

/** 提取最小化内部来源标识字段，剥离 `post_id` 等展示定位属性。 */
export function sourceReference(source: IndexedSource): IndexedSource {
  const {kind,id,version,group_id,revision} = source;
  return kind === 'group_knowledge_doc' ? {kind,id,version,group_id,revision} : {kind,id,version};
}

/** 将内部来源转换为对外传输/持久化格式（群知识文档使用 `doc_id` 而非 `id`）。 */
export function wireKnowledgeReference(source: IndexedSource) {
  const {kind,id,version,group_id,revision} = source;
  return kind === 'group_knowledge_doc' ? {kind,group_id,doc_id:id,revision,version} : {kind,id,version};
}

/** 将还原后的引用转换为接口响应格式。 */
export function wireKnowledgeCitation(source: RestoredCitation) {
  return source.kind === 'group_knowledge_doc' ? wireKnowledgeReference(source) : source;
}

/** 生成用于来源去重与精确匹配的规范 JSON 键。 */
export function referenceKey(source: IndexedSource): string {
  return JSON.stringify(wireKnowledgeReference(source));
}

/** 校验还原后引用附带的定位字段（`post_id`/`group_id`/`revision`）是否与来源种类匹配且无越界冗余字段。 */
export function validCitationLocation(source: RestoredCitation): boolean {
  if (source.kind === 'group_knowledge_doc') return validId(source.group_id) && validId(source.revision) && !('post_id' in source);
  if (source.kind === 'terms') return source.id <= 8 && !('post_id' in source) && !('group_id' in source);
  if (!validId(source.post_id) || ((source.kind === 'post' || source.kind === 'group_post') && source.id !== source.post_id)) return false;
  return isGroupKnowledgeKind(source.kind)
    ? typeof source.group_id === 'number' && Number.isSafeInteger(source.group_id) && source.group_id >= 1
    : !('group_id' in source);
}

/** 模型返回的知识库引用无效、伪造或越界时抛出的错误。 */
export class KnowledgeCitationError extends Error {
  constructor() {super('INVALID_CITATIONS');this.name='KnowledgeCitationError';}
}
const invalid=():never=>{throw new KnowledgeCitationError();};
const key=referenceKey;
/** Validate references against the exact sources already checked for this turn. */
// 解析模型结构化 JSON 回答，并支持 1-based 编号（`numbered=true`）或完整引用对象两种模式匹配 `verified` 白名单。
export function parseKnowledgeAnswer(text:string,verified:IndexedSource[],numbered=false):{answer:string;sources:IndexedSource[]} {
  let value:unknown;
  try {value=JSON.parse(text);} catch {return invalid();}
  if(!value || typeof value!=='object' || Array.isArray(value)) return invalid();
  const object=value as Record<string,unknown>;
  if(Object.keys(object).length!==2 || typeof object.answer!=='string' || !object.answer.trim() || !object.answer.isWellFormed() || Buffer.byteLength(object.answer,'utf8')>65536 || !Array.isArray(object.citations) || object.citations.length<1 || object.citations.length>20) return invalid();
  const permitted=new Map(verified.map(source=>[key(source),source]));
  const seen=new Set<string>();const sources:IndexedSource[]=[];
  for(const raw of object.citations) {
    let matched:IndexedSource|undefined;
    if (numbered) {
      // 编号模式下索引从 1 开始，直接映射至 `verified` 列表对应槽位。
      if (typeof raw!=='number' || !Number.isInteger(raw) || raw<1 || raw>verified.length) return invalid();
      matched=verified[raw-1];
    } else {
      const citation = parseKnowledgeReference(raw);
      if (!citation) return invalid();
      matched = permitted.get(key(citation));
    }
    if(!matched || seen.has(key(matched))) return invalid();
    seen.add(key(matched));sources.push({...matched});
  }
  return {answer:object.answer,sources};
}
