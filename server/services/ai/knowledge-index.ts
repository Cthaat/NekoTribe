// 外部知识索引服务（向量/分块检索引擎）HTTP 客户端。
// 依据查询作用域路由至公开索引或群组索引端点，执行严格的凭证/URL/响应结构及权限边界校验，
// 并在开启 `AI_KNOWLEDGE_INDEX_FALLBACK=lexical` 时对瞬态不可用返回 `null` 以回退数据库词法检索。

import type { KnowledgeHit } from './knowledge-turn';
import { isGroupKnowledgeKind, parseKnowledgeReference } from './knowledge-citations';
import { approvedGroupCapability, documentCapability, documentCapabilityHeader } from '../../../scripts/knowledge-index/group-doc-contract.mjs';
import { normalizeAiHttpBaseUrl } from './model-configuration';
import scopeContract from '../../../specifications/requirements/ai-knowledge-scope.json';

/**
 * 向外部知识索引服务请求按相关性排序的候选来源与分块偏移。
 * 未配置索引地址或触发允许的词法降级时返回 `null`；严格核验返回候选的类型、群组归属、去重性与分块范围。
 */
export async function discoverIndexedSources(query: string, limit: number, signal?: AbortSignal, groupId?: number, approved?: {viewerId:number; documents:boolean}): Promise<KnowledgeHit[] | null> {
  // 审批群组模式下按是否查询群知识文档附加对应能力协商头。
  const capability = approved && (approved.documents ? documentCapability : approvedGroupCapability);
  if (approved && groupId === undefined) throw Error('INDEX_QUERY_INVALID');
  const address = process.env.AI_KNOWLEDGE_INDEX_URL;
  if (!address) return null;
  signal?.throwIfAborted();
  const term = query.trim();
  if (!term || !term.isWellFormed() || Buffer.byteLength(term) > 256 ||
      /[\u0000-\u001f\u007f]/.test(term) || !Number.isInteger(limit) || limit < 1 || limit > 20) {
    throw Error('INDEX_QUERY_INVALID');
  }
  const token = process.env.AI_INDEX_SERVICE_TOKEN;
  const lexicalFallback = process.env.AI_KNOWLEDGE_INDEX_FALLBACK === 'lexical';
  if (Buffer.byteLength(address) > 2048 || !token || token.length < 32 || token.length > 512 || /[^!-~]/.test(token)) {
    throw Error('INDEX_CONFIGURATION_INVALID');
  }
  let base: string;
  try { base = normalizeAiHttpBaseUrl(address); }
  catch { throw Error('INDEX_CONFIGURATION_INVALID'); }
  // 限制索引单次检索最长 11 秒，并与调用方 AbortSignal 联合中止。
  const deadline = AbortSignal.timeout(11000);
  let response: Response;
  try {
    const path = groupId === undefined ? '/internal/v1/knowledge/search' : scopeContract.group_index_path;
    response = await fetch(base + path, {
      method:'POST', redirect:'manual', signal:signal ? AbortSignal.any([signal,deadline]) : deadline,
      headers:{authorization:`Bearer ${token}`,'content-type':'application/json','x-neko-knowledge-chunks':'1','x-neko-knowledge-group-sources':'1', ...(capability === undefined ? {} : {[documentCapabilityHeader]:capability})},
      body:JSON.stringify({query:term,limit,...(groupId === undefined ? {} : {group_id:groupId}), ...(approved === undefined ? {} : {viewer_id:approved.viewerId})}),
    });
  } catch {
    // 仅在配置了词法降级且非调用方主动取消时静默降级为 null。
    if (lexicalFallback && !signal?.aborted) return null;
    throw Error('INDEX_UNAVAILABLE');
  }
  if (response.status !== 200 || !response.body) {
    await response.body?.cancel().catch(() => {});
    if (lexicalFallback && !signal?.aborted && [429, 502, 503, 504].includes(response.status)) return null;
    throw Error('INDEX_UNAVAILABLE');
  }
  // 有界流式读取响应体（上限 8KB），防止恶意或异常超大响应。
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let length = 0;
  try {
    for (;;) {
      const {value,done} = await reader.read();
      if (done) break;
      length += value.length;
      if (length > 8192) throw Error('INDEX_RESPONSE_INVALID');
      chunks.push(value);
    }
  } finally {
    await reader.cancel().catch(() => {});
  }
  signal?.throwIfAborted();
  // 校验响应信封的精确字段数、协议版本以及回显的 `group_id`/`capability` 防止越界混返。
  const result: unknown = JSON.parse(new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(Buffer.concat(chunks)));
  if (!result || typeof result !== 'object' || Object.keys(result).length !== (groupId === undefined ? 2 : approved === undefined ? 3 : 4) ||
      (capability !== undefined && (!('capability' in result) || result.capability !== capability)) ||
      (groupId !== undefined && (!('group_id' in result) || result.group_id !== groupId)) ||
      !('version' in result) || result.version !== 1 ||
      !('candidates' in result) || !Array.isArray(result.candidates) || result.candidates.length > limit) throw Error('INDEX_RESPONSE_INVALID');
  const seen = new Set<string>();
  return result.candidates.map((candidate: unknown) => {
    if (!candidate || typeof candidate !== 'object' || Array.isArray(candidate)) throw Error('INDEX_RESPONSE_INVALID');
    const {chunk,...wire} = candidate as Record<string,unknown>;
    const reference = parseKnowledgeReference(wire);
    if (!reference || (chunk !== undefined && (typeof chunk !== 'number' || !Number.isInteger(chunk) || chunk < 0 || chunk > 102))) throw Error('INDEX_RESPONSE_INVALID');
    // 严格隔离文档检索与帖子检索结果：文档模式仅接受同群知识文档且必含分块索引；其余模式拒绝文档类型。
    if (approved?.documents
      ? reference.kind !== 'group_knowledge_doc' || reference.group_id !== groupId || chunk === undefined
      : reference.kind === 'group_knowledge_doc' || (groupId !== undefined && !isGroupKnowledgeKind(reference.kind))) throw Error('INDEX_RESPONSE_INVALID');
    const key = `${reference.kind}:${reference.id}`;
    if (seen.has(key)) throw Error('INDEX_RESPONSE_INVALID');
    seen.add(key);
    return {...reference,chunk};
  });
}
