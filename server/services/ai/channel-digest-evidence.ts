// 频道消息摘要的证据采集与一致性复核模块。
// 在独立只读事务中校验会话、频道可见权限、审批群组白名单与 B2.2 数据库迁移状态，
// 拉取并截断消息快照，支持在模型推理后进行逐字段 TOCTOU 复核以防来源漂移。

import { createHash } from 'node:crypto';
import { isError, type H3Event } from 'h3';
import oracledb from 'oracledb';
import { requireFeatureSchema } from '~/server/database/readiness';
import type { SchemaFeature } from '~/server/database/schema.mjs';
import { channelManagementRoles, channelMemberEligibility, channelMemberFrom,
  channelMessageEligibility, channelMessageUtc, readableChannelMessages, verifiedChannelClock
} from '~/server/services/v2/chat-channel-visibility';
import { v2ServiceUnavailable } from '~/server/utils/auth-entry-errors';
import { readActiveSession, type AccessSessionClaims } from '~/server/utils/auth-session';
import { v2Conflict, v2Connection, v2NotFound, v2Unauthorized } from '~/server/utils/v2';
import { hasSummaryText } from './post-summary-evidence';

// 频道与消息 ID 允许的最大合法值（15 位十进制正整数上限）。
export const digestMaxId = 999999999999999;
const utcFormat = 'YYYY-MM-DD"T"HH24:MI:SS.FF6"Z"';
const membershipFormat = 'YYYY-MM-DD HH24:MI:SS.FF6';
const oracleRows = { outFormat: oracledb.OUT_FORMAT_OBJECT };
// 校验用户是否为目标频道所属群组的合格成员；私密频道额外要求具备管理角色。
const currentAudience = `SELECT c.group_id, c.is_private,
    TO_CHAR(gm.joined_at, '${membershipFormat}') AS joined_at
  ${channelMemberFrom}
  WHERE c.channel_id=:channel_id AND ${channelMemberEligibility}
    AND (c.is_private=0 OR gm.role IN (${channelManagementRoles}))`;
// 结合入群时间、频道消息时区偏移与公开作者档案过滤出当前用户可读消息集。
const readable = `WITH membership AS (
    SELECT SYS_EXTRACT_UTC(FROM_TZ(TO_TIMESTAMP(:joined_at,'${membershipFormat}'),:member_offset)) AS joined_utc
    FROM dual
  ), eligible_channel AS (
    SELECT m.message_id, m.channel_id, m.group_id, m.thread_root_id,
      ${channelMessageUtc} AS created_utc,
      SYS_EXTRACT_UTC(FROM_TZ(m.updated_at,:channel_offset)) AS updated_utc
    FROM n_chat_messages m CROSS JOIN membership
    WHERE m.channel_id=:channel_id AND m.group_id=:group_id AND ${channelMessageEligibility}
      AND EXISTS (SELECT 1 FROM v_user_profile_public a WHERE a.user_id=m.author_id)
  ), readable AS (${readableChannelMessages})`;
// 将选中的消息集合按时间正序投影出摘要所需的正文与微秒级 UTC 时间戳。
const pageProjection = `SELECT p.message_id, p.thread_root_id, m.content,
    TO_CHAR(p.created_utc,'${utcFormat}') AS created_at,
    TO_CHAR(p.updated_utc,'${utcFormat}') AS updated_at
  FROM selected p JOIN n_chat_messages m ON m.message_id=p.message_id
    AND m.channel_id=p.channel_id AND m.group_id=p.group_id
  ORDER BY p.created_utc, p.message_id`;

/** 频道摘要的分页采样入参。 */
export interface ChannelDigestInput {
  before: number | null;
  limit: number;
}

/** 单条消息的摘要证据，包含完整字节哈希与安全截断后的模型输入文本。 */
interface MessageEvidence {
  id: number;
  root: number | null;
  createdAt: string;
  version: string;
  digest: string;
  text: string;
}

/** 单次只读查询采集的频道完整证据快照，用于推理前输入构造与推理后冲突校验。 */
interface ChannelEvidence {
  groupId: number;
  isPrivate: number;
  grantedAt: string;
  membershipOffset: string;
  messageOffset: string;
  beforeAt: string | null;
  messages: MessageEvidence[];
}

/** Oracle 查询返回的原始消息行结构。 */
interface MessageRow {
  MESSAGE_ID: number;
  THREAD_ROOT_ID: number | null;
  CONTENT: string | null;
  CREATED_AT: string;
  UPDATED_AT: string;
}

/** 校验正整数 ID 落在安全范围 `(0, digestMaxId]` 内。 */
function validId(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 && value <= digestMaxId;
}

/** 校验微秒级 ISO-8601 UTC 字符串格式与真实日历有效性，防止异常时间值流入快照比对。 */
function checkedUtc(value: unknown): string {
  if (typeof value !== 'string' || !/^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{6}Z$/.test(value)) {
    v2ServiceUnavailable();
  }
  const wholeSecond = value.slice(0, 19) + '.000Z';
  const date = new Date(wholeSecond);
  if (value.startsWith('0000') || Number.isNaN(date.getTime()) || date.toISOString() !== wholeSecond) v2ServiceUnavailable();
  return value;
}

/**
 * 将数据库消息行规范化为证据对象：校验内容完整性与字节配额，
 * 对完整 UTF-8 字节计算 SHA-256，并在 UTF-8 字符边界安全截断至 1024 字节。
 */
function readMessages(rows: MessageRow[]): MessageEvidence[] {
  let totalBytes = 0;
  return rows.map(row => {
    const { MESSAGE_ID: id, THREAD_ROOT_ID: root, CONTENT: content } = row;
    if (!validId(id) || (root !== null && !validId(root)) ||
        (content !== null && (typeof content !== 'string' || !content.isWellFormed()))) v2ServiceUnavailable();
    // N_CHAT_MESSAGES.CONTENT is VARCHAR2(4000). The driver returns the full
    // value once, and the hash covers those bytes before the model prefix is cut.
    const bytes = Buffer.from(content ?? '', 'utf8');
    totalBytes += bytes.length;
    if (bytes.length > 65536 || totalBytes > 524288) v2ServiceUnavailable();
    // 回退 UTF-8 续字节（10xxxxxx），避免将多字节字符截成乱码。
    let end = Math.min(bytes.length, 1024);
    while (end > 0 && end < bytes.length && ((bytes[end] ?? 0) & 0xc0) === 0x80) end--;
    return { id, root, createdAt: checkedUtc(row.CREATED_AT), version: checkedUtc(row.UPDATED_AT),
      digest: createHash('sha256').update(bytes).digest('hex'), text: bytes.subarray(0, end).toString('utf8') };
  });
}

/**
 * 在只读事务内按当前用户权限与审批白名单查询频道证据。
 * 首次调用按时间倒序采样并过滤有效摘要文本；传入 `previous` 时按原消息 ID 集精确回查用于复核。
 */
async function selectChannelDigest(
  connection: oracledb.Connection, userId: number, channelId: number, input: ChannelDigestInput,
  approvedGroups: ReadonlySet<number> | undefined, signal: AbortSignal, previous: ChannelEvidence | undefined
): Promise<ChannelEvidence> {
  // 1. 校验频道存在性、成员资格与所属群组是否位于审批白名单中。
  const audience = await connection.execute<{ GROUP_ID: number; IS_PRIVATE: number; JOINED_AT: string }>(
    currentAudience, { user_id: userId, channel_id: channelId }, oracleRows);
  const row = audience.rows?.[0];
  if (!row) v2NotFound();
  const { GROUP_ID: groupId, IS_PRIVATE: isPrivate } = row;
  if (audience.rows?.length !== 1 || !validId(groupId) || (isPrivate !== 0 && isPrivate !== 1)) v2ServiceUnavailable();
  const clock = verifiedChannelClock();
  if (!clock || typeof row.JOINED_AT !== 'string' || row.JOINED_AT.length !== 26) v2ServiceUnavailable();
  checkedUtc(row.JOINED_AT.replace(' ', 'T') + 'Z');
  const grantedAt = row.JOINED_AT;
  if (!approvedGroups?.has(groupId)) v2ServiceUnavailable();
  signal.throwIfAborted();

  // 2. 校验依赖的线程化聊天表结构及 B2.2 必需迁移已部署完成。
  // The same strict B2.2 catalog is a deployment input, never applied by a request.
  await requireFeatureSchema(connection, 'chat-threads' as SchemaFeature);
  const { rows: steps } = await connection.execute(
    "SELECT step_id FROM n_schema_migrations WHERE step_id IN ('b22-chat-thread-root','b22-chat-thread-roster')");
  if (steps?.length !== 2) v2ServiceUnavailable();
  signal.throwIfAborted();
  const binds = { user_id: userId, channel_id: channelId, group_id: groupId,
    joined_at: grantedAt, channel_offset: clock.channelOffset, member_offset: clock.memberOffset };

  // 3. 若指定了游标锚点消息，先确认该消息当前仍可读并解析其创建时间。
  let beforeAt: string | null = null;
  if (input.before !== null) {
    const { rows } = await connection.execute<{ BEFORE_AT: string }>(`${readable}
      SELECT TO_CHAR(created_utc,'${utcFormat}') AS before_at FROM readable WHERE message_id=:before_id`,
      { ...binds, before_id: input.before }, oracleRows);
    if (!rows?.length) v2NotFound();
    if (rows.length !== 1) v2ServiceUnavailable();
    beforeAt = checkedUtc(rows[0]?.BEFORE_AT);
  }

  // 4. 复核模式按首次使用的精确 ID 列表回查（任一丢失即 404）；首次模式按游标倒序取样并过滤可摘要内容。
  let messages: MessageEvidence[];
  if (previous) {
    const ids = previous.messages.map(message => message.id);
    const { rows } = ids.length ? await connection.execute<MessageRow>(`${readable}, selected AS (
      SELECT p.* FROM readable p WHERE p.message_id IN (
        SELECT id FROM JSON_TABLE(:used_ids,'$[*]' COLUMNS(id NUMBER PATH '$'))
      )) ${pageProjection}`,
      { ...binds, used_ids: JSON.stringify(ids) }, oracleRows) : { rows: [] };
    if (rows?.length !== ids.length) v2NotFound();
    messages = readMessages(rows ?? []);
  } else {
    const cursor = beforeAt === null ? '' : `WHERE (p.created_utc < TO_TIMESTAMP(:before_at,'${utcFormat}')
      OR (p.created_utc=TO_TIMESTAMP(:before_at,'${utcFormat}') AND p.message_id<:before_id))`;
    const { rows } = await connection.execute<MessageRow>(`${readable}, selected AS (
      SELECT * FROM (
        SELECT p.* FROM readable p ${cursor} ORDER BY p.created_utc DESC, p.message_id DESC
      ) WHERE ROWNUM<=:sample_size
    ) ${pageProjection}`, { ...binds, sample_size: input.limit,
      ...(beforeAt === null ? {} : { before_at: beforeAt, before_id: input.before }) }, oracleRows);
    if (!rows || rows.length > input.limit) v2ServiceUnavailable();
    messages = readMessages(rows).filter(message => hasSummaryText(message.text));
  }
  signal.throwIfAborted();
  return { groupId, isPrivate, grantedAt, beforeAt, messages,
    membershipOffset: clock.memberOffset, messageOffset: clock.channelOffset };
}

/**
 * 打开独立只读事务验证活跃会话并采集频道摘要证据。
 * 当传入 `previous` 时执行严格的二次快照比对，若成员权限、时区或任一消息内容/版本变化则抛出 409 冲突。
 */
export async function readChannelDigestEvidence(
  event: H3Event, claims: AccessSessionClaims, channelId: number, input: ChannelDigestInput,
  groups: ReadonlySet<number> | undefined, signal: AbortSignal, previous?: ChannelEvidence
): Promise<ChannelEvidence> {
  signal.throwIfAborted();
  const connection = await v2Connection(event).catch(() => v2ServiceUnavailable());
  let confirmed = false;
  let evidence: ChannelEvidence;
  try {
    // 启用只读事务获取一致性读视图，保证会话校验与消息查询处于同一快照点。
    await connection.execute('SET TRANSACTION READ ONLY');
    if (!await readActiveSession(connection, claims)) v2Unauthorized();
    signal.throwIfAborted();
    evidence = await selectChannelDigest(connection, claims.userId, channelId, input, groups, signal, previous);
    await connection.commit();
    confirmed = true;
  } catch (error) {
    if (signal.aborted) signal.throwIfAborted();
    // 仅透传 401/404 业务状态，其余数据库或校验异常统一折叠为 503。
    if (isError(error) && (error.statusCode === 401 || error.statusCode === 404)) throw error;
    v2ServiceUnavailable();
  } finally {
    try { await connection.close(); } catch { if (confirmed) v2ServiceUnavailable(); }
  }
  signal.throwIfAborted();
  // 推理后复核阶段：任一元数据或消息哈希/版本发生漂移均拒绝返回摘要，避免引用过期来源。
  if (previous && (evidence.groupId !== previous.groupId || evidence.isPrivate !== previous.isPrivate ||
      evidence.grantedAt !== previous.grantedAt || evidence.beforeAt !== previous.beforeAt ||
      evidence.membershipOffset !== previous.membershipOffset || evidence.messageOffset !== previous.messageOffset ||
      evidence.messages.some((item, index) => {
        const prior = previous.messages[index];
        return !prior || item.id !== prior.id || item.root !== prior.root || item.createdAt !== prior.createdAt ||
          item.version !== prior.version || item.digest !== prior.digest || item.text !== prior.text;
      }))) v2Conflict('来源已变更');
  return evidence;
}
