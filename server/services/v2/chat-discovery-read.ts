/**
 * 聊天发现与读取通用基础设施模块。
 * 为全局消息搜索、线程详情读取等读接口提供严格的 ID/UTC 游标校验、查询参数白名单过滤、
 * 部署时钟证明守卫、线程 Schema 迁移就绪检查以及数据库连接安全释放封装。
 */
import type { Connection } from 'oracledb';
import { getRequestURL, type H3Event } from 'h3';
import { requireFeatureSchema } from '~/server/database/readiness';
import type { SchemaFeature } from '~/server/database/schema.mjs';
import { v2ServiceUnavailable } from '~/server/utils/auth-entry-errors';
import { v2BadRequest, v2Connection, v2Rows } from '~/server/utils/v2';
import { isChatOffset, verifiedChannelClock } from './chat-channel-visibility';

/** Oracle 6 位微秒精度 ISO-8601 UTC 时间格式模板（与游标分页键对齐）。 */
export const chatUtcFormat = 'YYYY-MM-DD"T"HH24:MI:SS.FF6"Z"';
// 严格匹配 `YYYY-MM-DDTHH:MM:SS.ffffffZ` 27 位 UTC 时间串。
const utcPattern = /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{6}Z$/;

/** 类型守卫：判断值是否为正安全整数（排除小数、0、负数与精度丢失整数）。 */
export function chatPositiveId(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

/** 解析路由或查询参数中的正整数 ID，拒绝空白字符、前导零与越界数值。 */
export function chatDiscoveryId(raw: string | undefined): number {
  const id = Number(raw);
  if (!raw || raw.trim() !== raw || !/^[1-9][0-9]*$/.test(raw) || !chatPositiveId(id)) v2BadRequest('id 参数错误');
  return id;
}

/** 校验微秒级 UTC 时间字符串格式与真实日历有效性（如拦截 0000 年或 2 月 30 日等非法日期）。 */
export function isChatUtc(value: unknown): value is string {
  if (typeof value !== 'string' || value.length !== 27 || !utcPattern.test(value) || value.startsWith('0000')) return false;
  // Check the civil second without truncating the Oracle key's six digits.
  // 截取整秒交由 Date 往返校验公历合法性，避免 6 位微秒被 JS Date 截断掩盖问题。
  const wholeSecond = value.slice(0, 19) + '.000Z';
  const date = new Date(wholeSecond);
  return !Number.isNaN(date.getTime()) && date.toISOString() === wholeSecond;
}

/**
 * 校验请求查询参数严格属于白名单集合且不允许重复传参。
 * 利用 `allowed.delete(key)` 在单次遍历中同时拒绝未知键与重复出现的已知键。
 */
export function chatDiscoveryQuery(event: H3Event, keys: string[]): URLSearchParams {
  const query = getRequestURL(event).searchParams;
  const allowed = new Set(keys);
  for (const key of query.keys()) {
    if (!allowed.delete(key)) v2BadRequest('查询参数错误');
  }
  return query;
}

/** 校验必需的时区偏移量配置；缺失或格式非法时以 503 服务不可用中止。 */
export function requireChatOffset(offset: string | undefined): string {
  if (!isChatOffset(offset)) v2ServiceUnavailable();
  return offset;
}

/** 要求频道时钟部署证明已配置完成，否则抛出 503 防止跨时区误判入群可见窗口。 */
export function provenChannelClock() {
  const clock = verifiedChannelClock();
  if (!clock) v2ServiceUnavailable();
  return clock;
}

/** 校验 `chat-threads` 特性表结构就绪且两条关键线程迁移记录均已写入迁移表。 */
export async function requireRecordedChatThreads(connection: Connection): Promise<void> {
  await requireFeatureSchema(connection, 'chat-threads' as SchemaFeature);
  const steps = await v2Rows(connection,
    `SELECT step_id FROM n_schema_migrations WHERE step_id IN (:root_step, :roster_step)`,
    { root_step: 'b22-chat-thread-root', roster_step: 'b22-chat-thread-roster' });
  if (steps.length !== 2) v2ServiceUnavailable();
}

/**
 * 为聊天发现读操作托管 Oracle 数据库连接生命周期。
 * 建连失败映射为 503；若读回调已产出非空结果但关闭连接失败，同样返回 503 避免吞掉连接异常。
 */
export async function withChatDiscoveryConnection<T>(
  event: H3Event,
  read: (connection: Connection) => Promise<T>
): Promise<T> {
  const connection = await v2Connection(event).catch(() => v2ServiceUnavailable());
  let hasSuccess = false;
  try {
    const result = await read(connection);
    hasSuccess = result !== null;
    return result;
  } finally {
    try { await connection.close(); }
    catch { if (hasSuccess) v2ServiceUnavailable(); }
  }
}
