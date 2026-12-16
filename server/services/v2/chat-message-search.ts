/**
 * 单会话/单频道聊天消息搜索条件构造模块。
 * 依据 `chat-message-search.json` 规范校验关键词、发送者与时间范围参数，
 * 生成可直接拼接到消息列表查询中的参数化 SQL `WHERE` 片段与绑定字典。
 */
import policy from '../../../specifications/requirements/chat-message-search.json';
import { v2BadRequest } from '~/server/utils/v2';

// 严格 RFC3339 时间戳正则（要求必须携带 Z 或 ±HH:MM 时区偏移）。
const rfc3339 = /^\d{4}-\d{2}-\d{2}T(?:[01]\d|2[0-3]):[0-5]\d:[0-5]\d(?:\.\d+)?(?:Z|[+-](?:[01]\d|2[0-3]):[0-5]\d)$/;

/**
 * 校验并规范化搜索时间边界参数。
 * 除正则匹配外，还通过公历日期往返检查过滤非法日期（如 2 月 30 日）及越界年份，最终统一转为 `+00:00` 偏移格式。
 */
function timestamp(value: unknown, name: string): string | undefined {
  if (value === undefined) return;
  if (typeof value !== 'string' || !rfc3339.test(value)) v2BadRequest(`${name} 参数错误`);
  const date = value.slice(0, 10);
  const day = new Date(`${date}T00:00:00Z`);
  const instant = new Date(value);
  if (date.startsWith('0000') || !Number.isFinite(instant.getTime()) || !Number.isFinite(day.getTime()) ||
      day.toISOString().slice(0, 10) !== date || instant.getUTCFullYear() < 1 ||
      instant.getUTCFullYear() > 9999) v2BadRequest(`${name} 参数错误`);
  return instant.toISOString().replace(/Z$/, '+00:00');
}

/**
 * 解析局部聊天搜索查询参数，返回是否启用过滤（`active`）、拼接后的 SQL 谓词（`where`）及绑定值（`binds`）。
 * 频道消息查询使用表别名 `m`，私聊消息查询使用表别名 `dm`。
 */
export function chatMessageSearch(query: Record<string, unknown>, kind: 'channel' | 'direct') {
  const alias = kind === 'channel' ? 'm' : 'dm';
  const filters: string[] = [];
  const binds: Record<string, string | number> = {};
  const add = (predicate: string, name: string, value: string | number) => {
    filters.push(predicate.replaceAll('{message}', alias));
    binds[name] = value;
  };
  if (query.q !== undefined && typeof query.q !== 'string') v2BadRequest('q 参数错误');
  const keyword = query.q?.trim();
  if (keyword) {
    // 按 UTF-8 字节数校验关键词上限，防止多字节字符突破数据库索引/绑定长度约束。
    if (Buffer.byteLength(keyword, 'utf8') > policy.max_keyword_bytes) v2BadRequest('q 超过最大长度');
    add(policy.sql.keyword, 'search_keyword', keyword);
  }
  const rawSender = query.sender_id;
  if (rawSender !== undefined) {
    const sender = Number(rawSender);
    if (typeof rawSender !== 'string' || !/^[1-9][0-9]*$/.test(rawSender) || !Number.isSafeInteger(sender)) {
      v2BadRequest('sender_id 参数错误');
    }
    add(kind === 'channel' ? policy.sql.channel_sender : policy.sql.direct_sender, 'search_sender', sender);
  }
  const start = timestamp(query.start_at, 'start_at');
  const end = timestamp(query.end_at, 'end_at');
  if (start && end && start >= end) v2BadRequest('开始时间须早于结束时间');
  if (start) add(policy.sql.start, 'search_start', start);
  if (end) add(policy.sql.end, 'search_end', end);
  return { active: filters.length > 0, where: filters.join('\n'), binds };
}
