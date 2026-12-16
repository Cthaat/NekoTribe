// AI 审核建议会话客户端：面向审核员提供针对帖子/评论（含群组内容）的 AI 建议拉取、多会话历史聚合、
// 翻页加载更早记录、新建会话、触发建议生成及审核反馈评分，并对建议结构与站规引用做严格校验。
import type { GenerationDelta } from './ai-stream';
import { v2RequestData } from './client';
import { validateAiConversationPage } from '../../utils/ai-conversation-page';
import { citationTarget } from '@/services/ai-writing-controller';
import { aiModelVersion, isAiReplyConfigRevision } from '@/utils/ai-model-version';

// 允许生成 AI 审核建议的目标类型、风险分类、处置建议与审核员反馈枚举
const targetTypes = ['post', 'comment', 'group_post', 'group_post_comment'] as const;
const risks = ['none', 'spam', 'harassment', 'hate', 'violence', 'adult', 'misinformation', 'copyright', 'other'] as const;
const recommendations = ['no_action', 'human_review', 'consider_removal'] as const;
export const moderationRatings = ['helpful', 'incorrect', 'insufficient'] as const;
export type ModerationRating = typeof moderationRatings[number];
type TargetType = typeof targetTypes[number];
export type ModerationAdviceTarget = { kind: TargetType; id: number };
type Rule = { id: number; version: string; href: string };
// 被审核内容的可跳转来源定位信息
export type ModerationAdviceSource = { postId: number; groupId: number | null; commentId: number | null };
type Advice = {
  risk: typeof risks[number]; reason: string; recommendation: typeof recommendations[number];
  rules: Rule[]; source: ModerationAdviceSource | null;
  analysisMode: 'text_only' | 'text_and_images';
};
// 单条审核建议助手消息（聚合模型元数据、结构化建议与审核员评分）
export type ModerationAdviceMessage = {
  id: string;
  conversationId: string;
  sequence: number;
  createdAt: string;
  modelVersion: string | null;
  configRevision: number | null;
  advice: Advice | null;
  rating: ModerationRating | null;
};
// 同一审核目标跨多个历史会话聚合后的状态快照（含各会话更早消息的翻页游标与最新序号）
export type ModerationAdviceHistory = {
  conversationId: string | null;
  sequence: number;
  messages: ModerationAdviceMessage[];
  older: Map<string, HistoryCursor>;
  latestSequences: Map<string, number>;
};
type HistoryCursor = {before: number; forwardOnly: boolean};
type HistoryRow = {sequence: number; message: ModerationAdviceMessage | null};

const base = '/api/v2/ai/conversations';
// 约定的审核会话作用域标题格式，用于精确匹配并过滤属于当前审核目标的会话
const scopedTitle = ({kind, id}: ModerationAdviceTarget) => `moderation:${kind}:${id}`;
const path = (id: string) => `${base}/${encodeURIComponent(id)}`;
// 识别会话被并发删除导致的 404 错误，以便聚合流程安全跳过已失效会话
function isMissingConversation(error: unknown): boolean {
  const response = error as {statusCode?: number; status?: number} | null;
  return (response?.statusCode ?? response?.status) === 404;
}
const isUuid = (value: unknown): value is string => typeof value === 'string' &&
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value);
const isId = (value: unknown): value is number => typeof value === 'number' &&
  Number.isSafeInteger(value) && value > 0 && value <= 999999999999999;
function oneOf<const T extends string>(values: readonly T[], value: unknown): value is T {
  return values.some(option => option === value);
}
function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('Invalid moderation response');
  return value as Record<string, unknown>;
}

// 规范化审核目标参数：兼容历史别名 group_comment -> group_post_comment，非法类型或 ID 返回 null
export function moderationAdviceTarget(kind: unknown, id: unknown): ModerationAdviceTarget | null {
  const normalized = kind === 'group_comment' ? 'group_post_comment' : kind;
  return oneOf(targetTypes, normalized) && isId(id) ? {kind: normalized, id} : null;
}

// 校验并解析结构化审核建议：核对目标匹配、风险与建议枚举、理由 UTF-8 字节上限（1200B）及站规引用去重映射
function parseAdvice(raw: unknown, target: ModerationAdviceTarget): Advice | null {
  if (raw === null || raw === undefined) return null;
  const {risk, reason, recommendation, rules, rule_ids, target: rawTarget, analysis_mode: mode} = record(raw);
  const {kind, id, post_id: postId, group_id: groupId} = record(rawTarget);
  // 若该条建议指向其他目标则视为不匹配并忽略
  if (kind !== target.kind || id !== target.id) return null;
  if (!oneOf(risks, risk) || !oneOf(recommendations, recommendation) ||
      (mode !== undefined && mode !== 'text_only' && mode !== 'text_and_images') ||
      typeof reason !== 'string' || !reason.trim() || new TextEncoder().encode(reason).length > 1200 ||
      !Array.isArray(rules) || !rules.length || rules.length > 4 || !Array.isArray(rule_ids) ||
      rule_ids.length !== rules.length || new Set(rule_ids).size !== rules.length) {
    throw new Error('Invalid moderation advice');
  }
  // 使用 unseen 集合保证 rules 与 rule_ids 一一对应且无重复
  const unseen = new Set<unknown>(rule_ids);
  const grouped = target.kind === 'group_post' || target.kind === 'group_post_comment';
  const comment = target.kind === 'comment' || target.kind === 'group_post_comment';
  // 校验来源定位一致性：帖子自身 postId 必须等于 target.id，群组内容必须带 groupId，非群组内容不得带 groupId
  const source = isId(postId) && (comment || postId === target.id) &&
    (grouped ? isId(groupId) : groupId == null)
    ? { postId, groupId: isId(groupId) ? groupId : null, commentId: comment ? target.id : null }
    : null;
  return {risk, reason, recommendation, source, analysisMode: mode ?? 'text_only', rules: rules.map(rawRule => {
    const {kind, id, version} = record(rawRule);
    if (kind !== 'terms' || !isId(id) || !unseen.delete(id) || typeof version !== 'string') {
      throw new Error('Invalid moderation rule');
    }
    const link = citationTarget({kind, id, version});
    if (link?.kind !== 'terms') throw new Error('Invalid moderation rule');
    return {id, version, href: link.href};
  })};
}

// 创建审核建议 API 客户端，通过 run 包装器执行所有底层 HTTP 请求
export function createModerationAdviceApi(run: <T>(request: () => Promise<T>) => Promise<T>) {
  // 读取单页会话消息并校验 UUID 唯一性、序号严格单调递增及游标边界
  async function readPage(id: string, target: ModerationAdviceTarget, signal: AbortSignal,
    cursor: {before_sequence: number} | {after_sequence: number}, limit = 50) {
    const parsed: HistoryRow[] = [];
    let sequence = 'after_sequence' in cursor ? cursor.after_sequence : 0;
    signal.throwIfAborted();
    const rows = await run(() => v2RequestData<unknown, undefined, typeof cursor & {limit: number}>(`${path(id)}/messages`, {
      query: {...cursor, limit}, signal,
    }));
    if (!Array.isArray(rows) || rows.length > limit) throw new Error('Invalid moderation history');
    const ids = new Set<string>();
    for (const row of rows) {
      const {message_id, conversation_id, sequence_no, role, created_at, moderation_advice, moderation_feedback, model_version, config_revision} = record(row);
      if (!isUuid(message_id) || ids.has(message_id) || conversation_id !== id || !isId(sequence_no) ||
          sequence_no <= sequence || sequence_no > 9999999999 ||
          ('before_sequence' in cursor && sequence_no >= cursor.before_sequence) ||
          typeof created_at !== 'string') {
        throw new Error('Invalid moderation message');
      }
      ids.add(message_id);
      sequence = sequence_no;
      let message: ModerationAdviceMessage | null = null;
      // 仅向界面暴露 assistant 生成的建议消息，其余角色仍保留序号占位以维持游标连续性
      if (role === 'assistant') {
        const advice = parseAdvice(moderation_advice, target);
        message = {
          id: message_id,
          conversationId: id,
          sequence: sequence_no,
          createdAt: created_at,
          modelVersion: aiModelVersion(role, model_version),
          configRevision: isAiReplyConfigRevision(role, config_revision) ? config_revision : null,
          advice,
          rating: advice && oneOf(moderationRatings, moderation_feedback) ? moderation_feedback : null,
        };
      }
      parsed.push({sequence, message});
    }
    return parsed;
  }

  // 仅正向游标回退方案：从头顺扫直到 before 边界，仅保留最后 50 条以模拟反向分页窗口
  async function readForwardPage(id: string, target: ModerationAdviceTarget, signal: AbortSignal,
    result: HistoryRow[] = [], before = 10_000_000_000) {
    let after = result.at(-1)?.sequence ?? 0;
    for (;;) {
      const page = await readPage(id, target, signal, {after_sequence: after});
      result = [...result, ...page.filter(row => row.sequence < before)].slice(-50);
      const last = page.at(-1)?.sequence ?? after;
      if (page.length < 50 || last >= before) return result;
      after = last;
    }
  }

  // 读取会话最新一页消息；若检测到旧服务端忽略 before_sequence 并从序号 1 返回满页，则自动回退到正向扫尾
  async function readConversation(id: string, target: ModerationAdviceTarget, signal: AbortSignal) {
    const head = await readPage(id, target, signal, {before_sequence: 10_000_000_000});
    // A server that ignores the backward cursor may have returned page one.
    const forwardOnly = head.length === 50 && head[0]?.sequence === 1;
    return {rows: forwardOnly ? await readForwardPage(id, target, signal, head) : head, forwardOnly};
  }
  const visibleMessages = (rows: HistoryRow[]) => rows.flatMap(row => row.message ? [row.message] : []);
  // 将多个存活会话的建议消息按创建时间与 ID 降序合并，并以最新会话作为当前续写上下文
  function assembleHistory(
    latestSequences: Map<string, number>,
    messages: ModerationAdviceMessage[],
    older: Map<string, HistoryCursor>
  ): ModerationAdviceHistory {
    const [conversationId, sequence] = latestSequences.entries().next().value ?? [null, 0];
    const remaining = messages.filter(message => latestSequences.has(message.conversationId));
    remaining.sort((a, b) => b.createdAt.localeCompare(a.createdAt) || b.id.localeCompare(a.id));
    return {conversationId, sequence, latestSequences, messages: remaining, older};
  }

  return {
    // 删除指定审核会话并校验空回执
    async remove(id: string, signal: AbortSignal) {
      const data = await run(() => v2RequestData<unknown>(path(id), {method:'DELETE', signal}));
      if (data !== null) throw new Error('Invalid delete receipt');
    },
    // 提交审核员对某条 AI 建议的评分，并回读该条消息以确认落库后的最新状态
    async rate(message: ModerationAdviceMessage, rating: ModerationRating, target: ModerationAdviceTarget, signal: AbortSignal) {
      const endpoint = `${path(message.conversationId)}/messages/${encodeURIComponent(message.id)}/moderation-feedback`;
      const receipt = record(await run(() => v2RequestData<unknown, {rating: ModerationRating}>(endpoint, {
        method: 'PUT', body: {rating}, signal,
      })));
      if (receipt.message_id !== message.id || receipt.rating !== rating) throw new Error('Invalid moderation feedback receipt');
      // 精准回查目标序号对应的单条消息，确保前端状态与持久化记录完全一致
      const [row] = await readPage(message.conversationId, target, signal, {after_sequence: message.sequence - 1}, 1);
      const confirmed = row?.message;
      return confirmed?.id === message.id && confirmed.sequence === message.sequence &&
        confirmed.advice && confirmed.rating === rating ? confirmed : null;
    },
    // 分页遍历目标对应的全部审核会话并拉取各自最新一页，汇总出初始历史视图及更早翻页游标
    async history(target: ModerationAdviceTarget, signal: AbortSignal): Promise<ModerationAdviceHistory> {
      const messages: ModerationAdviceMessage[] = [];
      const older = new Map<string, HistoryCursor>();
      const latestSequences = new Map<string, number>();
      let after: string | null = null;
      do {
        signal.throwIfAborted();
        const cursor: string | null = after;
        const data = record(await run(() => v2RequestData<unknown, undefined, {limit: number; purpose:'moderation'; target_type: TargetType; target_id: number; after_id?: string}>(base, {
          query: {limit: 50, purpose:'moderation', target_type: target.kind, target_id: target.id, ...(cursor ? {after_id: cursor} : {})}, signal,
        })));
        const {items, next_cursor} = data;
        if (!Array.isArray(items) || items.length > 50) {
          throw new Error('Invalid moderation conversation page');
        }
        const entries = items.map(raw => {
          const {conversation_id: id, purpose, group_id, title} = record(raw);
          if (!isUuid(id)) throw new Error('Invalid moderation conversation');
          return {id, purpose, group_id, title};
        });
        const next = validateAiConversationPage(entries.map(entry => entry.id), cursor, next_cursor);
        for (const {id, purpose, group_id, title} of entries) {
          // 仅聚合用途、群组为空且标题严格匹配当前目标的审核会话
          if (purpose !== 'moderation' || group_id !== null || title !== scopedTitle(target)) continue;
          try {
            const entry = await readConversation(id, target, signal);
            latestSequences.set(id, entry.rows.at(-1)?.sequence ?? 0);
            messages.push(...visibleMessages(entry.rows));
            const before = entry.rows[0]?.sequence;
            // 仅当满页且首页最小序号大于 1 时记录向更早消息翻页的游标
            if (entry.rows.length === 50 && before && before > 1) older.set(id, {before, forwardOnly: entry.forwardOnly});
          } catch (error) {
            if (!isMissingConversation(error)) throw error;
          }
        }
        after = next;
      } while (after);
      return assembleHistory(latestSequences, messages, older);
    },
    // 基于上一次历史快照中的 older 游标继续加载各会话更早的审核建议，自动剔除已删除会话
    async older(previous: ModerationAdviceHistory, target: ModerationAdviceTarget, signal: AbortSignal): Promise<ModerationAdviceHistory> {
      const messages = [...previous.messages];
      const older = new Map<string, HistoryCursor>();
      const latestSequences = new Map(previous.latestSequences);
      for (const [id, {before, forwardOnly}] of previous.older) {
        try {
          const rows = forwardOnly ? await readForwardPage(id, target, signal, [], before) :
            await readPage(id, target, signal, {before_sequence: before});
          const first = rows[0]?.sequence;
          if (rows.length === 50 && first && first > 1) older.set(id, {before:first, forwardOnly});
          messages.push(...visibleMessages(rows));
        } catch (error) {
          if (!isMissingConversation(error)) throw error;
          // 遇到 404 时从存活会话表移除，assembleHistory 会顺带过滤其旧消息
          latestSequences.delete(id);
        }
      }
      return assembleHistory(latestSequences, messages, older);
    },
    // 为指定审核目标创建新的审核会话，并校验服务端回执中的用途与作用域标题
    async create(target: ModerationAdviceTarget, signal: AbortSignal) {
      const title = scopedTitle(target);
      const data = record(await run(() => v2RequestData<unknown, {purpose: 'moderation'; title: string}>(base, {
        method: 'POST', body: {purpose: 'moderation', title}, signal,
      })));
      if (!isUuid(data.conversation_id) || data.purpose !== 'moderation' || data.group_id !== null || data.title !== title) {
        throw new Error('Invalid moderation conversation');
      }
      return data.conversation_id;
    },
    // 在指定审核会话中触发新一轮 AI 审核建议生成：返回 true 表示已生成（序号 +1），false 表示证据不足
    async generate(id: string, target: ModerationAdviceTarget, locale: 'zh' | 'en', sequence: number, signal: AbortSignal, skillId?: 'moderation-advice', onDelta?: GenerationDelta) {
      const result = record(await run(() => v2RequestData<unknown, {
        target_type: TargetType; target_id: number; locale: 'zh' | 'en'; expected_sequence: number; skill_id?: 'moderation-advice';
      }>(`${path(id)}/moderation-generate`, {
        method: 'POST', signal,
        body: {target_type: target.kind, target_id: target.id, locale, expected_sequence: sequence, ...(skillId ? {skill_id: skillId} : {})}, ...(onDelta ? {onDelta} : {})})));
      if (result.status === 'insufficient_evidence' && result.message === null) return false;
      const receipt = record(result.message);
      if (result.status === 'generated' && isUuid(receipt.message_id) &&
          receipt.conversation_id === id && receipt.sequence_no === sequence + 1 && receipt.role === 'assistant') return true;
      throw new Error('Invalid moderation generation receipt');
    },
  };
}
