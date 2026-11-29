import type { Connection } from 'oracledb';
import { getRequestURL, type H3Event } from 'h3';
import { requireFeatureSchema } from '~/server/database/readiness';
import type { SchemaFeature } from '~/server/database/schema.mjs';
import { v2ServiceUnavailable } from '~/server/utils/auth-entry-errors';
import { v2BadRequest, v2Connection, v2Rows } from '~/server/utils/v2';

export const chatUtcFormat = 'YYYY-MM-DD"T"HH24:MI:SS.FF6"Z"';
const utcPattern = /^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}\.[0-9]{6}Z$/;
const offsetPattern = /^(?:[+-](?:0[0-9]|1[01]):[0-5][0-9]|-12:00|\+1[2-3]:[0-5][0-9]|\+14:00)$/;

export function chatPositiveId(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

export function chatDiscoveryId(raw: string | undefined): number {
  const id = Number(raw);
  if (!raw || raw.trim() !== raw || !/^[1-9][0-9]*$/.test(raw) || !chatPositiveId(id)) v2BadRequest('id 参数错误');
  return id;
}

export function isChatUtc(value: unknown): value is string {
  if (typeof value !== 'string' || value.length !== 27 || !utcPattern.test(value) || value.startsWith('0000')) return false;
  // Check the civil second without truncating the Oracle key's six digits.
  const wholeSecond = value.slice(0, 19) + '.000Z';
  const date = new Date(wholeSecond);
  return !Number.isNaN(date.getTime()) && date.toISOString() === wholeSecond;
}

export function chatDiscoveryQuery(event: H3Event, keys: string[]): URLSearchParams {
  const query = getRequestURL(event).searchParams;
  const allowed = new Set(keys);
  for (const key of query.keys()) {
    if (!allowed.delete(key)) v2BadRequest('查询参数错误');
  }
  return query;
}

export function requireChatOffset(offset: string | undefined): string {
  if (!offset || offset.length !== 6 || !offsetPattern.test(offset)) v2ServiceUnavailable();
  return offset;
}

export function provenChannelClock() {
  // Verify a fixed offset for each legacy writer and that joined_at denotes
  // the effective grant of the current membership. A shared offset is valid
  // only when the deployment has proved it for both sources.
  if (process.env.NEKO_NUXT_CHAT_THREAD_JOIN_SOURCE !== 'verified-joined-at' ||
      process.env.NEKO_NUXT_CHAT_THREAD_ACCESS_WINDOWS !== 'verified-current-channel-grants') v2ServiceUnavailable();
  const channelOffset = requireChatOffset(process.env.NEKO_NUXT_CHAT_THREAD_UTC_OFFSET);
  const memberOffset = requireChatOffset(process.env.NEKO_NUXT_CHAT_MEMBER_UTC_OFFSET);
  return { channelOffset, memberOffset };
}

export async function requireRecordedChatThreads(connection: Connection): Promise<void> {
  await requireFeatureSchema(connection, 'chat-threads' as SchemaFeature);
  const steps = await v2Rows(connection,
    `SELECT step_id FROM n_schema_migrations WHERE step_id IN (:root_step, :roster_step)`,
    { root_step: 'b22-chat-thread-root', roster_step: 'b22-chat-thread-roster' });
  if (steps.length !== 2) v2ServiceUnavailable();
}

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
