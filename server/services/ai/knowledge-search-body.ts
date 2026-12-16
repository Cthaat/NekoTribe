// 知识库问答请求体有界读取与严格 JSON 校验模块。
// 提供 4KB 上限的请求体解析，并导出通用的顶层 JSON 成员计数守卫 `hasTooManyAiBodyMembers`，
// 被多条 AI 路由复用来阻止重复键（JSON 覆盖）及畸形参数。

import type { Readable } from 'node:stream';
import { readBoundedBody } from '../../utils/bounded-body';

/** 知识库生成接口允许的可选请求参数。 */
interface KnowledgeSearchBody {
  phrase?: string;
  skillId?: 'knowledge-answer';
  expectedSequence?: number;
}

/** 校验 AI 会话乐观序号是否为落在 `[1, 9_999_999_999]` 内的整数。 */
export function isExpectedAiSequence(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= 9_999_999_999;
}

/** Read at most 4096 bytes into memory, regardless of request headers. */
export function readKnowledgeSearchBody(stream: Readable): Promise<KnowledgeSearchBody> {
  return readBoundedAiBody(stream).then(parseKnowledgeSearchBody);
}

/** 从 HTTP 流中读取最多 4096 字节，超限或流异常统一抛出 `INVALID_KNOWLEDGE_BODY`。 */
export function readBoundedAiBody(stream: Readable): Promise<Buffer> {
  return readBoundedBody(stream, 4096).catch(() => {
    throw new Error('INVALID_KNOWLEDGE_BODY');
  });
}

/** Validates a bounded UTF-8 generation body before any business or model work. */
// 空请求体视作无附加选项；非空时严格校验 UTF-8、白名单键名、无重复键以及各字段取值范围。
export function parseKnowledgeSearchBody(bytes: Uint8Array): KnowledgeSearchBody {
  if (bytes.length === 0) return {};
  if (bytes.length > 4096) throw new Error('INVALID_KNOWLEDGE_BODY');
  let value: unknown;
  let text: string;
  try {
    text = new TextDecoder('utf-8', {fatal:true, ignoreBOM:true}).decode(bytes);
    value = JSON.parse(text);
  } catch {
    throw new Error('INVALID_KNOWLEDGE_BODY');
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('INVALID_KNOWLEDGE_BODY');
  const body = value as Record<string, unknown>;
  const keys = Object.keys(body);
  // 结合原始文本顶层成员计数与解析后键数，拦截 `{"a":1,"a":2}` 类重复键绕过。
  if (keys.some(key => key !== 'search_phrase' && key !== 'skill_id' && key !== 'expected_sequence') ||
      hasTooManyAiBodyMembers(text, keys.length)) throw new Error('INVALID_KNOWLEDGE_BODY');
  const result: KnowledgeSearchBody = {};
  if (Object.hasOwn(body, 'expected_sequence')) {
    if (!isExpectedAiSequence(body.expected_sequence)) throw new Error('INVALID_KNOWLEDGE_BODY');
    result.expectedSequence = body.expected_sequence;
  }
  if (Object.hasOwn(body, 'skill_id')) {
    if (body.skill_id !== 'knowledge-answer') throw new Error('INVALID_KNOWLEDGE_BODY');
    result.skillId = body.skill_id;
  }
  if (Object.hasOwn(body, 'search_phrase')) {
    if (typeof body.search_phrase !== 'string' || !body.search_phrase.isWellFormed()) throw new Error('INVALID_KNOWLEDGE_BODY');
    const phrase = body.search_phrase.trim();
    if (!phrase || /[\u0000-\u001f\u007f]/.test(phrase) || Buffer.byteLength(phrase,'utf8') > 256) throw new Error('INVALID_KNOWLEDGE_BODY');
    result.phrase = phrase;
  }
  return result;
}

/** JSON syntax must be checked before counting top-level keys. */
// 扫描合法 JSON 文本中嵌套深度为 1 的键值对冒号总数；若超过 `limit`（通常为 `Object.keys().length`），说明存在重复键或超量成员。
export function hasTooManyAiBodyMembers(text: string, limit: number): boolean {
  let depth=0, fields=0, inString=false, escaped=false;
  for (const ch of text) {
    if (inString) {
      if (escaped) escaped=false;
      else if (ch==='\\') escaped=true;
      else if (ch==='"') inString=false;
    } else if (ch==='"') inString=true;
    else if (ch==='{' || ch==='[') depth++;
    else if (ch==='}' || ch===']') depth--;
    else if (ch===':' && depth===1 && ++fields>limit) return true;
  }
  return false;
}
