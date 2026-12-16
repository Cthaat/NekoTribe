// AI 审核建议请求校验、持久化记录编解码与底层材料新鲜度复核模块。
// 围绕 `ai-moderation-advice.json` 契约与社区条款目录，校验模型结构化输出、采集被审正文并计算摘要，
// 支持在历史读取与落库事务前后比对正文、条款版本及 v2 图文图片引用是否漂移。

import { createHash } from 'node:crypto';
import type { H3Event } from 'h3';
import type { Connection } from 'oracledb';
import contract from '../../../specifications/requirements/ai-moderation-advice.json';
import catalog from '../../../specifications/requirements/ai-public-terms-catalog.json';
import { v2Auth, v2BadRequest, v2Conflict, v2Rows, v2ServerError } from '~/server/utils/v2';
import { hasTooManyAiBodyMembers } from './knowledge-search-body';
import { readTermsAuthority } from './public-terms-authority';
import { parseTermsCatalog } from './public-terms-source';
import { moderationImagesCurrent, validImageReferences, type ImageReference } from './vision-image-record';

/** 审核建议支持的四类目标对象（帖子、评论、群帖子、群评论）。 */
export type ModerationTargetType = keyof typeof contract.queries;
/** 审核规则与理由语言区域。 */
export type ModerationLocale = 'zh' | 'en';

/** 审核建议生成接口解析后的入参结构。 */
export interface ModerationRequest {
  target_type: ModerationTargetType;
  target_id: number;
  expected_sequence: number;
  locale: ModerationLocale;
  skill_id?: 'moderation-advice';
}

/** 被审核目标的定位与内容 SHA-256 摘要快照。 */
interface TargetReference {
  target_type: ModerationTargetType;
  target_id: number;
  group_id: number | null;
  post_id: number;
  digest: string;
}

/** 模型返回的结构化审核结论。 */
interface Advice {
  risk: string;
  reason: string;
  recommendation: string;
  rule_ids: number[];
}

interface AdviceRecord {
  target: TargetReference;
  locale: ModerationLocale;
  terms_digest: string;
  terms_generation: number;
  skill_generation: number;
  advice: Advice;
}

/** 持久化在会话消息中的审核建议记录（v1 仅文本分析，v2 额外绑定帖子图片引用）。 */
export type ModerationAdviceRecord = AdviceRecord & (
  { version: 1 } | { version: 2; image_sources: ImageReference[] }
);

const signedLimit = 999_999_999_999_999;
const validId = (value: unknown): value is number => typeof value === 'number' && Number.isSafeInteger(value) &&
  value > 0 && value <= signedLimit;
const validDigest = (value: unknown): value is string => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value) && value.length === 64;
const validKind = (value: unknown): value is ModerationTargetType => typeof value === 'string' && Object.hasOwn(contract.queries, value);
const validLocale = (value: unknown): value is ModerationLocale => value === 'zh' || value === 'en';
const grouped = (kind: ModerationTargetType) => kind.startsWith('group_');
const post = (kind: ModerationTargetType) => kind === 'post' || kind === 'group_post';
function fields(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}
const rulesFor = (locale: ModerationLocale) => parseTermsCatalog(catalog).filter(row => row.locale === locale);
export const moderationPrompt = contract.system;
export const moderationResponseSchema = contract.responseSchema;
/** 审核建议因模型配置、推理或输出结构不合规范不可用时抛出的领域错误。 */
export class ModerationAdviceUnavailable extends Error {}

/** 解析并严格校验审核建议请求体，拦截重复键、未知字段与越界序号。 */
export function parseModerationRequest(bytes: Uint8Array): ModerationRequest {
  try {
    const text = new TextDecoder('utf-8', {fatal:true,ignoreBOM:true}).decode(bytes);
    const request = fields(JSON.parse(text));
    const hasSkill = !!request && Object.hasOwn(request, 'skill_id');
    const fieldCount = hasSkill ? 5 : 4;
    if (request && Object.keys(request).length === fieldCount && !hasTooManyAiBodyMembers(text, fieldCount) &&
        (!hasSkill || request.skill_id === 'moderation-advice') &&
        validKind(request.target_type) && validId(request.target_id) && validLocale(request.locale) &&
        typeof request.expected_sequence === 'number' && Number.isSafeInteger(request.expected_sequence) &&
        request.expected_sequence >= 0 && request.expected_sequence < 9999999999) {
      return {target_type:request.target_type,target_id:request.target_id,
        expected_sequence:request.expected_sequence,locale:request.locale,
        ...(hasSkill ? {skill_id:'moderation-advice' as const} : {})};
    }
  } catch { /* Return the same public error for malformed JSON. */ }
  v2BadRequest('审核建议参数错误');
}

/**
 * 校验结构化审核建议字段：枚举值合法、无风险时不得建议删除、理由 <=1200 字节，
 * 且引用的 1..4 条条款 ID 去重后全部属于当前语言允许的条款清单。
 */
function parseAdvice(value: unknown, allowed: number[]): Advice | null {
  const obj = fields(value);
  if (!obj || Object.keys(obj).length !== 4) return null;
  const {risk, reason, recommendation, rule_ids} = obj;
  if (typeof risk !== 'string' || !contract.responseSchema.properties.risk.enum.includes(risk) ||
      typeof recommendation !== 'string' || !contract.responseSchema.properties.recommendation.enum.includes(recommendation) ||
      (risk === 'none' && recommendation === 'consider_removal') ||
      typeof reason !== 'string' || !reason.isWellFormed() || !reason.trim() || Buffer.byteLength(reason) > 1200 ||
      !Array.isArray(rule_ids) || rule_ids.length < 1 || rule_ids.length > 4 ||
      new Set(rule_ids).size !== rule_ids.length || !rule_ids.every(id => typeof id === 'number' && allowed.includes(id))) return null;
  return {risk,reason,recommendation,rule_ids};
}

/** 解析并校验模型返回的原始 JSON 审核建议文本，不合规时统一抛出 `ModerationAdviceUnavailable`。 */
export function parseModelAdvice(raw: string, allowed: number[]): Advice {
  try {
    if (Buffer.byteLength(raw) <= 4096 && !hasTooManyAiBodyMembers(raw, 4)) {
      const advice = parseAdvice(JSON.parse(raw), allowed);
      if (advice) return advice;
    }
  } catch { /* Invalid model output is never returned to the client. */ }
  throw new ModerationAdviceUnavailable();
}

/** 反序列化并校验持久化的 v1/v2 审核建议记录（v2 仅限帖子且须附合法图片引用，v1 禁止携带图片字段）。 */
export function decodeModerationAdvice(text: string): ModerationAdviceRecord | null {
  try {
    const record = fields(JSON.parse(text));
    const target = fields(record?.target);
    if (!record || (record.version !== 1 && record.version !== 2) || !target || !validKind(target.target_type) ||
        !validId(target.target_id) || !validId(target.post_id) ||
        (post(target.target_type) && target.post_id !== target.target_id) ||
        (grouped(target.target_type) ? !validId(target.group_id) : target.group_id !== null) ||
        !validDigest(target.digest) || !validLocale(record.locale) || !validId(record.skill_generation) ||
        !validId(record.terms_generation) || !validDigest(record.terms_digest)) return null;
    if (!parseAdvice(record.advice, rulesFor(record.locale).map(rule => rule.id)) ||
        (record.version === 2 && (!post(target.target_type) || !validImageReferences(record.image_sources))) ||
        (record.version === 1 && 'image_sources' in record)) return null;
    return record as unknown as ModerationAdviceRecord;
  } catch {
    return null;
  }
}

/**
 * 读取待审目标的实时正文与社区条款权威快照，并计算目标定位与正文的带长度前缀 SHA-256 摘要。
 * 当 `allowImageOnly=true` 且目标为普通帖子时允许正文为空以支持纯图帖多模态审核。
 */
export async function readModerationMaterial(
  event: H3Event, connection: Connection, request: Pick<ModerationRequest,'target_type'|'target_id'|'locale'>,
  lockRules = false, allowImageOnly = false,
) {
  const actor = v2Auth(event);
  const rows = await v2Rows(connection, contract.queries[request.target_type], {actor_id:actor.userId,target_id:request.target_id});
  const row = rows[0];
  if (!row) return null;
  const {CONTENT,POST_ID,GROUP_ID,TEXT_LENGTH} = row;
  if (rows.length !== 1 || !validId(POST_ID) || (post(request.target_type) && POST_ID !== request.target_id) ||
      (grouped(request.target_type) ? !validId(GROUP_ID) : GROUP_ID !== null)) v2ServerError();
  // 仅普通帖子在多模态路径下允许正文为空，其余目标或超长内容（>1000 字符 / >4000 字节）返回 null 表示不可评估。
  const imageOnly = allowImageOnly && request.target_type === 'post' && (CONTENT === null || CONTENT === '');
  if (!imageOnly && (CONTENT === null || !validId(TEXT_LENGTH) || TEXT_LENGTH > 1000)) return null;
  const content = imageOnly ? '' : CONTENT;
  if (typeof content !== 'string' || !content.isWellFormed()) v2ServerError();
  if ((!content.trim() && !(allowImageOnly && request.target_type === 'post')) || Buffer.byteLength(content) > 4000) return null;
  const groupId = grouped(request.target_type) ? GROUP_ID as number : null;
  const hash = createHash('sha256');
  for (const value of ['moderation-target-v1',request.target_type,String(request.target_id),String(POST_ID),groupId === null ? '' : String(groupId),content]) {
    hash.update(`${Buffer.byteLength(value)}:`).update(value);
  }
  const authority = await readTermsAuthority(event, connection, catalog, {lock:lockRules});
  const selected = rulesFor(request.locale);
  return {
    target: {target_type:request.target_type,target_id:request.target_id,
      post_id:POST_ID,group_id:groupId,digest:hash.digest('hex')},
    content, authority,
    rules:selected.map(rule=>({id:rule.id,version:rule.version,title:rule.title,blocks:rule.blocks})),
  };
}

/**
 * 复核一条历史或待写入审核建议记录是否仍与当前数据库状态一致。
 * 同时核验目标内容摘要、条款权威摘要与代次，以及 v2 记录绑定的帖子图片集合；任一变化返回 `null`。
 */
export async function currentModerationAdvice(
  event: H3Event, connection: Connection, record: ModerationAdviceRecord, lockRules = false,
) {
  const current = await readModerationMaterial(event, connection, {...record.target,locale:record.locale}, lockRules, record.version === 2);
  if (!current || current.target.digest !== record.target.digest ||
      current.authority.digest !== record.terms_digest || current.authority.generation !== record.terms_generation) return null;
  if (record.version === 2) {
    const kind = record.target.target_type;
    if ((kind !== 'post' && kind !== 'group_post') ||
        !await moderationImagesCurrent(connection,v2Auth(event).userId,kind,record.target.target_id,record.image_sources)) return null;
  }
  return {
    ...record.advice,
    ...(record.version === 2 ? {analysis_mode:'text_and_images' as const} : {}),
    target: {kind:record.target.target_type,id:record.target.target_id,post_id:record.target.post_id,group_id:record.target.group_id},
    rules:current.rules.filter(rule=>record.advice.rule_ids.includes(rule.id)).map(({id,version})=>({kind:'terms' as const,id,version})),
  };
}

/** 强制要求审核建议底层依赖仍为最新快照，否则抛出 409 会话变更冲突。 */
export async function requireCurrentModerationAdvice(
  event: H3Event, connection: Connection, record: ModerationAdviceRecord, lock = false,
) {
  if (!await currentModerationAdvice(event, connection, record,lock)) v2Conflict('会话已变更，请重试');
}
