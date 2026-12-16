// AI 审核建议人工反馈（评分）校验与存储访问辅助模块。
// 基于 `ai-moderation-feedback.json` 契约提供反馈评分枚举验证、请求体解析、
// 反馈表存在性探测及单条评分查询，供审核反馈 HTTP 路由与 `conversation-store.ts` 复用。

import { createError as h3Error } from 'h3';
import type { Connection } from 'oracledb';
import { v2BadRequest, v2One } from '~/server/utils/v2';
import contract from '../../../specifications/requirements/ai-moderation-feedback.json';
import { hasTooManyAiBodyMembers } from './knowledge-search-body';

/** 审核员对 AI 审核建议可提交的三种评价等级。 */
export type ModerationRating = 'helpful' | 'incorrect' | 'insufficient';
/** 契约定义的审核反馈锁表、查询与写入 SQL 集合。 */
export const feedbackSql = contract.queries;

/** 判断值是否属于契约允许的反馈评分枚举。 */
export function validModerationRating(value: unknown): value is ModerationRating {
  return typeof value === 'string' && contract.ratings.includes(value);
}

/** 解析并校验仅含单一 `rating` 字段的审核反馈 JSON 请求体，拒绝重复键与非法枚举值。 */
export function parseModerationFeedback(bytes: Uint8Array): ModerationRating {
  try {
    const text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    const body: unknown = JSON.parse(text);
    if (body && typeof body === 'object' && Object.keys(body).length === 1 &&
        'rating' in body && validModerationRating(body.rating) && !hasTooManyAiBodyMembers(text, 1)) {
      return body.rating;
    }
  } catch { /* Malformed bodies share the public error below. */ }
  v2BadRequest('审核反馈参数错误');
}

/** 抛出脱敏的 50301 服务暂不可用错误，隐藏底层存储表缺失或异常细节。 */
export function feedbackUnavailable(): never {
  throw h3Error({statusCode:503,statusMessage:'Service temporarily unavailable',
    data:{code:50301,message:'服务暂不可用，请稍后重试。',data:null,meta:null}});
}

/** 探测审核反馈数据表是否已在当前数据库 schema 中部署就绪。 */
export async function feedbackTablePresent(connection: Connection): Promise<boolean> {
  try {
    return Boolean(await v2One(connection, feedbackSql.schema));
  } catch {
    feedbackUnavailable();
  }
}

/** 查询指定审核助手消息已保存的人工反馈评分；未评分返回 `undefined`，表结构或数据异常抛 50301。 */
export async function readModerationRating(connection: Connection, messageId: string) {
  try {
    const row = await v2One(connection, feedbackSql.read, {message_id:messageId});
    if (!row) return undefined;
    if (validModerationRating(row.RATING)) return row.RATING;
  } catch { /* Report a sanitized failure for unavailable or incompatible storage. */ }
  feedbackUnavailable();
}
