// 群运营草稿持久化记录规范与有效性复核模块。
// 封装 `ai-group-draft.json` 契约工具/提示词定义、证据 SHA-256 摘要算法及历史草稿解码器，
// 供 `group-draft.ts` 生成落库和 `conversation-store.ts` 读取/写入前新鲜度复核共同使用。

import { createHash } from 'node:crypto';
import type { H3Event } from 'h3';
import type { Connection } from 'oracledb';
import contract from '../../../specifications/requirements/ai-group-draft.json';
import { v2Conflict } from '~/server/utils/v2';
import { readGroupEvidence, readGroupSentimentEvidence, type GroupEvidence } from './group-evidence';
import { communitySentimentTool } from './sentiment-flow';

/** 契约中支持的群运营草稿类型（键集合对应各自的回溯天数配置）。 */
export type GroupDraftKind = keyof typeof contract.lookbackDays;

/** 持久化在 `n_ai_messages.content` 中的群运营草稿结构化 JSON 记录。 */
export interface GroupDraftRecord {
  version: 1;
  kind: GroupDraftKind;
  window_end: string;
  source_digest: string;
  example_count: number;
  skill_generation: number;
  draft: string;
  tools_used?: string[];
  search_term?: string;
  match_excerpt?: true;
  sentiment_source_digest?: string;
}

/** 根据草稿类型与情绪分析开关拼装系统提示词。 */
export function groupDraftSystem(kind: GroupDraftKind, sentiment = false) {
  return [contract.system,
    ...(kind === 'activity_plan' ? [contract.activityPlanInstruction] : []),
    ...(sentiment ? ['需要讨论情绪变化时可一并请求 community_sentiment_summary，只传空对象。将结果标明为样本趋势。服务不可用时利用其它资料继续，不编造情绪统计。'] : []),
  ].join('\n');
}
export const groupDraftTools = contract.tools;
export const groupDraftExamplesTool = contract.requiredTool;
// 搜索词约束：非空、首尾无空白、合法 UTF-16、UTF-8 不超 256 字节且不含 ASCII 控制字符。
export const validGroupSearchTerm = (value: unknown): value is string =>
  typeof value === 'string' && value.length > 0 && value === value.trim() &&
  value.isWellFormed() && Buffer.byteLength(value) <= 256 && !/[\u0000-\u001f\u007f]/.test(value);

/** 校验工具调用清单无重复、必含契约要求的示例查询工具，且全在白名单工具集内。 */
export function validGroupDraftTools(names: readonly unknown[]): boolean {
  return names.length <= groupDraftTools.length + 1 && names.includes(groupDraftExamplesTool) &&
    new Set(names).size === names.length &&
    names.every(name => name === communitySentimentTool.name || groupDraftTools.some(tool => tool.name === name));
}

/** 判断值是否为契约定义的合法草稿类型。 */
export function isGroupDraftKind(value: unknown): value is GroupDraftKind {
  return typeof value === 'string' && Object.hasOwn(contract.lookbackDays, value);
}

/** 按草稿类型获取统计回溯天数（当前仅支持 7 天或 30 天）。 */
export function groupLookback(kind: GroupDraftKind): 7 | 30 {
  const days = contract.lookbackDays[kind];
  if (days !== 7 && days !== 30) throw new Error('Unsupported group lookback window');
  return days;
}

/** 对群运营证据窗口与示例集计算带长度前缀的 SHA-256 摘要，避免字段边界拼接碰撞。 */
export function groupEvidenceDigest(data: GroupEvidence): string {
  const hash = createHash('sha256');
  const add = (value: string | number) => {
    const text = String(value);
    hash.update(Buffer.byteLength(text, 'utf8') + ':').update(text);
  };
  for (const value of ['group-evidence-v1', data.window_start, data.window_end, data.posts_count, data.comments_count]) add(value);
  for (const row of data.examples) {
    for (const value of [row.kind, row.source_id, row.post_id, row.excerpt]) add(value);
  }
  return hash.digest('hex');
}

/** 联合当期与上期双窗口证据计算社区情绪样本的复合 SHA-256 摘要。 */
export function groupSentimentDigest(evidence: {current:GroupEvidence;previous:GroupEvidence}) {
  return createHash('sha256').update(groupEvidenceDigest(evidence.current))
    .update('\n').update(groupEvidenceDigest(evidence.previous)).digest('hex');
}

/**
 * 反序列化并严格校验存储的群运营草稿 JSON。
 * 同时核验 `match_excerpt`/`search_term` 依赖关系与情绪工具/情绪摘要的对称存在约束，非法返回 `null`。
 */
export function decodeGroupDraft(content: string): GroupDraftRecord | null {
  try {
    const input = JSON.parse(content) as Partial<GroupDraftRecord> | null;
    if (input?.version !== 1 || !isGroupDraftKind(input.kind) ||
        typeof input.window_end !== 'string' ||
        !/^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{6}$/.test(input.window_end) ||
        typeof input.source_digest !== 'string' || !/^[a-f0-9]{64}$/.test(input.source_digest) ||
        typeof input.example_count !== 'number' || !Number.isInteger(input.example_count) ||
        input.example_count < 1 || input.example_count > 8 ||
        !Number.isSafeInteger(input.skill_generation) || input.skill_generation! < 1 ||
        typeof input.draft !== 'string' || !input.draft || !input.draft.isWellFormed() || Buffer.byteLength(input.draft) > 8192 ||
        (input.tools_used !== undefined && (!Array.isArray(input.tools_used) || !validGroupDraftTools(input.tools_used))) ||
        (input.search_term !== undefined && !validGroupSearchTerm(input.search_term)) ||
        (input.match_excerpt !== undefined && (input.match_excerpt !== true || input.search_term === undefined))) return null;
    // 是否使用情绪工具必须与 `sentiment_source_digest` 的存在及合法性严格一致。
    const hasSentiment = input.tools_used?.includes(communitySentimentTool.name) ?? false;
    if (hasSentiment !== (typeof input.sentiment_source_digest === 'string' && /^[a-f0-9]{64}$/.test(input.sentiment_source_digest)) ||
        (!hasSentiment && input.sentiment_source_digest !== undefined)) return null;
    return input as GroupDraftRecord;
  } catch {
    return null;
  }
}

/**
 * 按草稿记录的时间窗口与筛选条件重新查询数据库证据并比对 SHA-256 摘要。
 * 若主证据或可选情绪双窗口样本发生变化则返回 `null`，用于判定历史草稿是否失效。
 */
export async function recheckGroupDraft(
  event: H3Event, connection: Connection, groupId: number, draft: GroupDraftRecord
) {
  const options = {
    lookbackDays: groupLookback(draft.kind), windowEnd: draft.window_end,
    ...(draft.search_term === undefined ? {} : {searchTerm:draft.search_term}),
    matchExcerpt: draft.match_excerpt === true,
  };
  const evidence = await readGroupEvidence(event, connection, groupId, options);
  // 还原生成阶段因预算裁剪后实际参与推理的前 `example_count` 条示例。
  evidence.examples = evidence.examples.slice(0, draft.example_count);
  if (groupEvidenceDigest(evidence) !== draft.source_digest) return null;
  if (draft.sentiment_source_digest) {
    const samples = await readGroupSentimentEvidence(event,connection,groupId,options);
    if (groupSentimentDigest(samples) !== draft.sentiment_source_digest) return null;
  }
  return evidence;
}

/** 强制要求草稿底层证据仍与落库快照一致，否则抛出 409 会话变更冲突。 */
export async function requireCurrentGroupDraft(
  event: H3Event, connection: Connection, groupId: number, draft: GroupDraftRecord
): Promise<void> {
  if (!await recheckGroupDraft(event, connection, groupId, draft)) v2Conflict('会话已变更，请重试');
}
