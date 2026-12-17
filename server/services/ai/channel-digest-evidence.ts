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

export const digestMaxId = 999999999999999;
const utcFormat = 'YYYY-MM-DD"T"HH24:MI:SS.FF6"Z"';
const membershipFormat = 'YYYY-MM-DD HH24:MI:SS.FF6';
const oracleRows = { outFormat: oracledb.OUT_FORMAT_OBJECT };
const currentAudience = `SELECT c.group_id, c.is_private,
    TO_CHAR(gm.joined_at, '${membershipFormat}') AS joined_at
  ${channelMemberFrom}
  WHERE c.channel_id=:channel_id AND ${channelMemberEligibility}
    AND (c.is_private=0 OR gm.role IN (${channelManagementRoles}))`;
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
const pageProjection = `SELECT p.message_id, p.thread_root_id, m.content,
    TO_CHAR(p.created_utc,'${utcFormat}') AS created_at,
    TO_CHAR(p.updated_utc,'${utcFormat}') AS updated_at
  FROM selected p JOIN n_chat_messages m ON m.message_id=p.message_id
    AND m.channel_id=p.channel_id AND m.group_id=p.group_id
  ORDER BY p.created_utc, p.message_id`;

export interface ChannelDigestInput {
  before: number | null;
  limit: number;
}

interface MessageEvidence {
  id: number;
  root: number | null;
  createdAt: string;
  version: string;
  digest: string;
  text: string;
}

interface ChannelEvidence {
  groupId: number;
  isPrivate: number;
  grantedAt: string;
  membershipOffset: string;
  messageOffset: string;
  beforeAt: string | null;
  messages: MessageEvidence[];
}

interface MessageRow {
  MESSAGE_ID: number;
  THREAD_ROOT_ID: number | null;
  CONTENT: string | null;
  CREATED_AT: string;
  UPDATED_AT: string;
}

function validId(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0 && value <= digestMaxId;
}

function checkedUtc(value: unknown): string {
  if (typeof value !== 'string' || !/^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{6}Z$/.test(value)) {
    v2ServiceUnavailable();
  }
  const wholeSecond = value.slice(0, 19) + '.000Z';
  const date = new Date(wholeSecond);
  if (value.startsWith('0000') || Number.isNaN(date.getTime()) || date.toISOString() !== wholeSecond) v2ServiceUnavailable();
  return value;
}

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
    let end = Math.min(bytes.length, 1024);
    while (end > 0 && end < bytes.length && ((bytes[end] ?? 0) & 0xc0) === 0x80) end--;
    return { id, root, createdAt: checkedUtc(row.CREATED_AT), version: checkedUtc(row.UPDATED_AT),
      digest: createHash('sha256').update(bytes).digest('hex'), text: bytes.subarray(0, end).toString('utf8') };
  });
}

async function selectChannelDigest(
  connection: oracledb.Connection, userId: number, channelId: number, input: ChannelDigestInput,
  approvedGroups: ReadonlySet<number> | null | undefined, signal: AbortSignal, previous: ChannelEvidence | undefined
): Promise<ChannelEvidence> {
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
  if (approvedGroups !== null && !approvedGroups?.has(groupId)) v2ServiceUnavailable();
  signal.throwIfAborted();

  // The same strict B2.2 catalog is a deployment input, never applied by a request.
  await requireFeatureSchema(connection, 'chat-threads' as SchemaFeature);
  const { rows: steps } = await connection.execute(
    "SELECT step_id FROM n_schema_migrations WHERE step_id IN ('b22-chat-thread-root','b22-chat-thread-roster')");
  if (steps?.length !== 2) v2ServiceUnavailable();
  signal.throwIfAborted();
  const binds = { user_id: userId, channel_id: channelId, group_id: groupId,
    joined_at: grantedAt, channel_offset: clock.channelOffset, member_offset: clock.memberOffset };

  let beforeAt: string | null = null;
  if (input.before !== null) {
    const { rows } = await connection.execute<{ BEFORE_AT: string }>(`${readable}
      SELECT TO_CHAR(created_utc,'${utcFormat}') AS before_at FROM readable WHERE message_id=:before_id`,
      { ...binds, before_id: input.before }, oracleRows);
    if (!rows?.length) v2NotFound();
    if (rows.length !== 1) v2ServiceUnavailable();
    beforeAt = checkedUtc(rows[0]?.BEFORE_AT);
  }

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

export async function readChannelDigestEvidence(
  event: H3Event, claims: AccessSessionClaims, channelId: number, input: ChannelDigestInput,
  groups: ReadonlySet<number> | null | undefined, signal: AbortSignal, previous?: ChannelEvidence
): Promise<ChannelEvidence> {
  signal.throwIfAborted();
  const connection = await v2Connection(event).catch(() => v2ServiceUnavailable());
  let confirmed = false;
  let evidence: ChannelEvidence;
  try {
    await connection.execute('SET TRANSACTION READ ONLY');
    if (!await readActiveSession(connection, claims)) v2Unauthorized();
    signal.throwIfAborted();
    evidence = await selectChannelDigest(connection, claims.userId, channelId, input, groups, signal, previous);
    await connection.commit();
    confirmed = true;
  } catch (error) {
    if (signal.aborted) signal.throwIfAborted();
    if (isError(error) && (error.statusCode === 401 || error.statusCode === 404)) throw error;
    v2ServiceUnavailable();
  } finally {
    try { await connection.close(); } catch { if (confirmed) v2ServiceUnavailable(); }
  }
  signal.throwIfAborted();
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
