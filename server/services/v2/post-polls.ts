// 本文件封装普通帖子与群组帖子投票（Poll）的参数校验、建表持久化与聚合读取逻辑。
// 策略常量（选项数上下限、字节长度、SQL 语句）统一源自 specifications/requirements/post-polls.json。
// 上游被 posts.ts、groups.ts（发帖挂载与帖子读取）及 post-poll-http.ts（投票读写接口）调用。

import type { Connection } from 'oracledb';
import policy from '../../../specifications/requirements/post-polls.json';
import type { V2CreatePostPoll, V2PostPoll } from '../../../app/types/v2';
import { v2BadRequest, v2Boolean, v2Execute, v2NextId, v2Number, v2Rows, v2ServerError, v2String } from '~/server/utils/v2';
import { v2ServiceUnavailable } from '~/server/utils/auth-entry-errors';
import { hasNoDirectExtrasTable as hasNoSchemaTables, isMissingDirectExtras as isMissingTable } from './direct-media-links';

// 从需求策略文件导出的投票 SQL 语句映射
export const postPollSql = policy.sql;
// 投票归属类型：普通信息流帖子或群组帖子
export type PostPollKind = 'post' | 'group';
// 严格匹配带时区标识（Z 或 ±HH:MM）的 RFC3339 时间戳格式
const rfc3339 = /^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/;

/**
 * 解析并校验发帖请求中的可选 `poll` 创建参数。
 * 校验内容包括字段白名单、选项数量与 UTF-8 字节上限、去重以及 `closes_at` 真实日历日期合法性，
 * 校验通过后返回规范化（选项去首尾空白、截止时间转 UTC ISO）的建票参数。
 */
export function readPollCreation(value: unknown): V2CreatePostPoll | undefined {
  if (value === undefined) return;
  if (!value || typeof value !== 'object' || Array.isArray(value)) v2BadRequest('poll 参数错误');
  const {options, multiple, closes_at} = value as Record<string, unknown>;
  // 严格限定仅包含 options/multiple/closes_at 三个字段，并验证数量范围与基本类型
  if (Object.keys(value).length !== 3 || !Array.isArray(options) || options.length < policy.min_options ||
      options.length > policy.max_options || typeof multiple !== 'boolean' ||
      typeof closes_at !== 'string' || !rfc3339.test(closes_at)) v2BadRequest('poll 参数错误');
  const normalizedOptions = options.map(option => {
    if (typeof option !== 'string') v2BadRequest('投票选项参数错误');
    const text = option.trim();
    // 按 UTF-8 字节数限制选项长度，与数据库列字节上限保持一致
    if (!text || Buffer.byteLength(text,'utf8') > policy.max_option_bytes) v2BadRequest('投票选项参数错误');
    return text;
  });
  if (new Set(normalizedOptions).size !== normalizedOptions.length) v2BadRequest('投票选项不能重复');
  // 额外校验日历日期真实存在（如拦截 2026-02-31 被 Date 自动进位为 3 月），且年份位于 Oracle 支持区间内
  const date = closes_at.slice(0,10);
  const calendar = new Date(`${date}T00:00:00Z`);
  const cutoff = new Date(closes_at);
  if (!Number.isFinite(calendar.getTime()) || calendar.toISOString().slice(0,10) !== date ||
      !Number.isFinite(cutoff.getTime()) || cutoff.getUTCFullYear() < 1 || cutoff.getUTCFullYear() > 9999) {
    v2BadRequest('投票截止时间参数错误');
  }
  return {options:normalizedOptions,multiple,closes_at:cutoff.toISOString()};
}

/**
 * 在调用方既有发帖事务内为帖子附加投票主记录与全部选项行（不执行 autoCommit）。
 * 通过条件插入由数据库时钟判定截止时间晚于当前时间，避免应用服务器时钟漂移造成过期投票落库。
 */
export async function attachPostPoll(connection: Connection, kind: PostPollKind, postId: number, poll: V2CreatePostPoll) {
  const poll_id = await v2NextId(connection,'seq_post_poll_id');
  const inserted = await v2Execute(connection,postPollSql.insert_poll,{
    poll_id,post_id:kind === 'post' ? postId : null,group_post_id:kind === 'group' ? postId : null,
    allow_multiple:poll.multiple ? 1 : 0,closes_at:poll.closes_at,
  },false);
  // SQL 条件包含 closes_at > CURRENT_TIMESTAMP，影响 0 行表示截止时间早于或等于数据库当前时间
  if (inserted === 0) v2BadRequest('投票截止时间必须晚于当前时间');
  if (inserted !== 1) v2ServerError();
  // 按前端传入顺序写入 1-based 的 option_id
  for (const [index,option_text] of poll.options.entries()) {
    if (await v2Execute(connection,postPollSql.insert_option,{poll_id,option_id:index+1,option_text},false) !== 1) v2ServerError();
  }
}

/**
 * 读取指定帖子的投票详情、各选项得票占比及 `viewerId` 个人已选选项。
 * 当 `allowLegacy = true` 且数据库完全未安装投票相关表时安全降级返回 `undefined`；
 * 若出现部分表缺失（半迁移异常）则直接抛出 503 拒绝掩盖故障。
 */
export async function readPostPoll(connection: Connection, viewerId: number | null, kind: PostPollKind, postId: number,
  allowLegacy = false): Promise<V2PostPoll | undefined> {
  let rows;
  try {
    rows = await v2Rows(connection,postPollSql.read,{viewer_id:viewerId,is_group:kind === 'group' ? 1 : 0,post_id:postId});
  } catch (error) {
    if (!isMissingTable(error)) throw error;
    // 仅在旧环境完全不存在任何投票表且调用方显式允许兼容模式时降级，避免半迁移状态被静默吞掉
    if (allowLegacy && await hasNoSchemaTables(connection,postPollSql.any_table_present)) return;
    v2ServiceUnavailable();
  }
  const first = rows[0];
  if (!first) return;
  const total = v2Number(first.TOTAL_BALLOTS);
  return {
    poll_id:v2Number(first.POLL_ID),multiple:v2Boolean(first.ALLOW_MULTIPLE),closes_at:v2String(first.CLOSES_AT),
    closed:v2Boolean(first.IS_CLOSED),total_ballots:total,
    my_option_ids:rows.filter(row=>v2Boolean(row.SELECTED)).map(row=>v2Number(row.OPTION_ID)),
    options:rows.map(row=>{
      const votes = v2Number(row.VOTES_COUNT);
      // 得票百分比按总选票人数计算并保留一位小数（总票数为 0 时归零）
      return {option_id:v2Number(row.OPTION_ID),text:v2String(row.OPTION_TEXT),votes_count:votes,
        percent:total ? Math.round(votes * 1000 / total) / 10 : 0};
    }),
  };
}
