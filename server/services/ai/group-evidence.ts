// 群运营助手证据采集服务。
// 基于 `ai-group-evidence.json` 契约 SQL 查询公开群在指定时间窗口内的帖子/评论计数与摘录样本，
// 并支持按紧邻双窗口采集社区情绪对比证据，供 `group-draft.ts` 与 `group-draft-record.ts` 复用。

import type { H3Event } from 'h3';
import type { Connection } from 'oracledb';
import contract from '../../../specifications/requirements/ai-group-evidence.json';
import { v2Auth, v2BadRequest, v2Forbidden, v2Rows, v2ServerError } from '~/server/utils/v2';
import { sentimentWindowLimit } from './sentiment-flow';

/** 群运营证据查询参数。 */
interface EvidenceOptions {
  lookbackDays: 7 | 30;
  searchTerm?: string;
  matchExcerpt?: boolean;
  windowEnd?: string;
}

/** 单个时间窗口内的群运营统计数据与帖子/评论示例列表。 */
export interface GroupEvidence {
  window_start: string;
  window_end: string;
  posts_count: number;
  comments_count: number;
  examples: Array<{ kind: 'post' | 'comment'; source_id: number; post_id: number; excerpt: string }>;
}

// Oracle 返回的无时区后缀微秒时间戳格式校验器（固定 26 字符）。
const timestamp = /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{6}$/;
const validTimestamp = (value: unknown): value is string => typeof value === 'string' && value.length === 26 && timestamp.test(value);
const safeNumber = (value: unknown, min: number): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value >= min;

/** groupId is taken from the authenticated conversation, not from the model or request body. */
// 执行契约 SQL 读取群组窗口统计与最多 8 条示例；同时校验每行聚合头一致性与摘录码点上限。
export async function readGroupEvidence(
  event: H3Event,
  connection: Connection,
  groupId: number,
  { lookbackDays, searchTerm, matchExcerpt = false, windowEnd }: EvidenceOptions
): Promise<GroupEvidence> {
  const actorId = v2Auth(event).userId;
  if (!safeNumber(groupId, 1) || (lookbackDays !== 7 && lookbackDays !== 30) ||
      (searchTerm !== undefined && (!searchTerm || !searchTerm.isWellFormed() ||
        Buffer.byteLength(searchTerm, 'utf8') > 256 || /[\u0000-\u001f\u007f]/.test(searchTerm))) ||
      (windowEnd !== undefined && !validTimestamp(windowEnd))) {
    v2BadRequest('群运营资料参数错误');
  }

  const rows = await v2Rows(connection, contract.query, {
    actor_id: actorId, group_id: groupId, lookback_days: lookbackDays,
    search_term: searchTerm ?? null, match_excerpt: matchExcerpt ? 1 : 0, window_end: windowEnd ?? null,
  });
  const first = rows[0];
  // 契约查询内置了公开群管理员鉴权，空结果集表示无权访问或群非公开。
  if (!first) v2Forbidden('需要公开群的管理员权限');
  const { WINDOW_START, WINDOW_END, POSTS_COUNT, COMMENTS_COUNT } = first;
  if (rows.length > 8 || !validTimestamp(WINDOW_START) || !validTimestamp(WINDOW_END) ||
      WINDOW_START >= WINDOW_END || (windowEnd !== undefined && WINDOW_END !== windowEnd) ||
      !safeNumber(POSTS_COUNT, 0) || !safeNumber(COMMENTS_COUNT, 0)) {
    v2ServerError();
  }
  const evidence: GroupEvidence = {
    window_start: WINDOW_START, window_end: WINDOW_END,
    posts_count: POSTS_COUNT, comments_count: COMMENTS_COUNT, examples: [],
  };
  for (const row of rows) {
    // 验证所有结果行携带完全相同的窗口与聚合计数，防 SQL 异常笛卡尔积。
    if (row.WINDOW_START !== WINDOW_START || row.WINDOW_END !== WINDOW_END ||
        row.POSTS_COUNT !== POSTS_COUNT || row.COMMENTS_COUNT !== COMMENTS_COUNT) v2ServerError();
    const { KIND, SOURCE_ID, POST_ID, EXCERPT } = row;
    // 左连接无样本时契约查询返回单行全空示例列，此时结束循环返回空 examples。
    if (KIND === null && rows.length === 1 && SOURCE_ID === null && POST_ID === null && EXCERPT === null) break;
    if ((KIND !== 'post' && KIND !== 'comment') || !safeNumber(SOURCE_ID, 1) || !safeNumber(POST_ID, 1) ||
        (KIND === 'post' && SOURCE_ID !== POST_ID) || typeof EXCERPT !== 'string' ||
        !EXCERPT || !EXCERPT.isWellFormed() || [...EXCERPT].length > 400) v2ServerError();
    evidence.examples.push({ kind: KIND, source_id: SOURCE_ID, post_id: POST_ID, excerpt: EXCERPT });
  }
  return evidence;
}

/** 采集紧邻的当期与上期两个等长窗口样本，并按 `sentimentWindowLimit` 裁剪每期样本数量用于情绪趋势对比。 */
export async function readGroupSentimentEvidence(
  event: H3Event, connection: Connection, groupId: number, options: EvidenceOptions & {windowEnd: string},
) {
  const current = await readGroupEvidence(event,connection,groupId,options);
  const previous = await readGroupEvidence(event,connection,groupId,{...options,windowEnd:current.window_start});
  current.examples = current.examples.slice(0,sentimentWindowLimit);
  previous.examples = previous.examples.slice(0,sentimentWindowLimit);
  return {current,previous};
}
