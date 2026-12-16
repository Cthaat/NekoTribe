// 私信扩展能力（附件、引用回复、表情回应）的入参校验、附件加锁绑定、持久化与批量装配模块。
// 策略阈值与 SQL 定义来源于 specifications/requirements/direct-message-extras.json，
// 由 server/services/v2/chat.ts 在发送、读取与表情回应等私信流程中调用。

import type { H3Event } from 'h3';
import type { Connection } from 'oracledb';
import policy from '../../../specifications/requirements/direct-message-extras.json';
import type { V2DirectMessage } from '../../../app/types/v2';
import { v2MapMedia } from '~/server/models/v2';
import { normalizeLocalStorageKey } from '~/server/storage/local-path';
import { v2BadRequest, v2Boolean, v2Execute, v2NotFound, v2Number, v2One, v2RouterParam, v2Rows, v2ServerError, v2String } from '~/server/utils/v2';
import { v2ServiceUnavailable } from '~/server/utils/auth-entry-errors';
import { hasNoDirectExtrasTable, isMissingDirectExtras } from './direct-media-links';

/** 导出私信扩展规范（包含字段上限与 SQL 语句），供 chat.ts 复用。 */
export const directMessageExtras = policy;
/** 校验正安全整数 ID（用于消息、会话与媒体主键）。 */
const validId = (value: unknown): value is number =>
  typeof value === 'number' && Number.isSafeInteger(value) && value > 0;

/**
 * 从路由参数中严格解析正整数 `conversation_id` 与 `message_id`。
 * 要求十进制无前导零且在安全整数范围内，防止格式歧义或精度丢失。
 */
export function directMessageIds(event: H3Event) {
  function id(name: 'conversation_id' | 'message_id') {
    const raw = v2RouterParam(event,name);
    const numeric = Number(raw);
    if (!/^[1-9][0-9]*$/.test(raw) || !validId(numeric)) v2BadRequest(`${name} 参数错误`);
    return numeric;
  }
  return {conversationId:id('conversation_id'),messageId:id('message_id')};
}

/**
 * 校验并规范化发送私信时的请求体：
 * - `content` 可选但须为字符串且 UTF-8 字节数不超限；
 * - `media_ids` 须为不重复的正整数数组且数量不超过 `policy.max_media`；
 * - `reply_to_message_id` 为 null 或有效正整数；
 * - 文本与附件不能同时为空。
 */
export function directMessageInput(body: Record<string,unknown>) {
  const {content:raw,media_ids:mediaIds = [],reply_to_message_id:replyId = null} = body;
  if (raw !== undefined && typeof raw !== 'string') v2BadRequest('content 参数错误');
  const content = typeof raw === 'string' ? raw.trim() : '';
  if (Buffer.byteLength(content,'utf8') > policy.max_content_bytes) v2BadRequest('content 超过最大长度');
  if (!Array.isArray(mediaIds) || mediaIds.length > policy.max_media || !mediaIds.every(validId) ||
      new Set(mediaIds).size !== mediaIds.length) v2BadRequest('media_ids 参数错误');
  if (replyId !== null && !validId(replyId)) v2BadRequest('reply_to_message_id 参数错误');
  if (!content && !mediaIds.length) v2BadRequest('消息内容或附件不能为空');
  return {content,mediaIds,replyId};
}

/**
 * 校验私信表情回应参数：非空、同时满足 UTF-16 码元与 UTF-8 字节上限，且禁止包含 ASCII 控制字符。
 */
export function directMessageEmoji(value: unknown) {
  const emoji = typeof value === 'string' ? value.trim() : '';
  if (!emoji || emoji.length > policy.max_emoji_utf16_units ||
      Buffer.byteLength(emoji,'utf8') > policy.max_emoji_bytes || /[\u0000-\u001f\u007f]/.test(emoji)) {
    v2BadRequest('emoji 参数错误');
  }
  return emoji;
}

/**
 * 在事务内按媒体 ID 升序逐一锁定并校验私信附件（升序加锁可避免并发绑定死锁）。
 * 仅允许绑定当前发送者持有、路径位于 `private/chat/` 下且尚未被其他消息占用的媒体资源。
 */
export async function lockDirectAttachments(connection: Connection, ownerId: number, mediaIds: number[]) {
  // 按 ID 升序加行锁，统一加锁顺序防止多附件并发发送引发死锁
  for (const mediaId of [...mediaIds].sort((a,b)=>a-b)) {
    const asset = await v2One(connection,policy.sql.asset_lock,{media_id:mediaId,user_id:ownerId});
    let key: string | null = null;
    if (typeof asset?.STORAGE_KEY === 'string') {
      try { key = normalizeLocalStorageKey(asset.STORAGE_KEY); }
      catch { /* Malformed storage records are inaccessible. */ }
    }
    // 同时校验存储路径前缀与“未被引用”状态，防止越权复用公开/他人/已绑定媒体
    if (!key?.startsWith('private/chat/') || !await v2One(connection,policy.sql.asset_free,{media_id:mediaId})) {
      v2NotFound('附件不存在或无权使用');
    }
  }
}

/**
 * 在调用方已有事务中写入私信的回复关联与有序附件记录（`autoCommit=false`），
 * 任一写入受影响行数不为 1 立即抛出 500 触发回滚。
 */
export async function attachDirectMessageExtras(connection: Connection, messageId: number, mediaIds: number[], replyId: number | null) {
  if (replyId !== null && await v2Execute(connection,policy.sql.insert_reply,{message_id:messageId,reply_to_message_id:replyId},false) !== 1) {
    v2ServerError();
  }
  for (const [index,mediaId] of mediaIds.entries()) {
    if (await v2Execute(connection,policy.sql.insert_media,{message_id:messageId,media_id:mediaId,position:index+1},false) !== 1) v2ServerError();
  }
}

/**
 * 批量为私信列表装配附件、回复摘要与表情回应统计（原地挂载到每条 `V2DirectMessage` 对象上）。
 * 当数据库缺失扩展表（ORA-00942）时：仅当 `allowLegacy=true` 且确认全部扩展表均未建表才静默降级，否则返回 503。
 */
export async function hydrateDirectMessageExtras(
  connection: Connection,
  viewerId: number,
  messages: V2DirectMessage[],
  allowLegacy = false,
) {
  if (!messages.length) return;
  const byId = new Map(messages.map(message=>[message.message_id,message]));
  // 通过 JSON 数组绑定批量 ID，规避 Oracle IN 列表长度限制并复用执行计划
  const binds = {message_ids:JSON.stringify([...byId.keys()])};
  try {
    const media = await v2Rows(connection,policy.sql.list_media,binds);
    const replies = await v2Rows(connection,policy.sql.list_replies,binds);
    const reactions = await v2Rows(connection,policy.sql.list_reactions,{...binds,viewer_id:viewerId});
    for (const row of media) {
      const message = byId.get(v2Number(row.MESSAGE_ID));
      const assetId = v2Number(row.MEDIA_ID);
      if (!message || !validId(assetId)) v2ServerError();
      // 私信附件统一改写为受鉴权保护的私有内容接口地址，不暴露原始公网路径与缩略图
      (message.media ??= []).push(v2MapMedia({...row,PUBLIC_URL:`/api/v2/media/${assetId}/content`,THUMBNAIL_URL:null}));
    }
    for (const row of replies) {
      const message = byId.get(v2Number(row.MESSAGE_ID));
      const replyId = v2Number(row.REPLY_ID);
      if (!message || !validId(replyId)) v2ServerError();
      message.reply_to = {message_id:replyId,content:v2String(row.REPLY_CONTENT).trim(),author_name:v2String(row.REPLY_AUTHOR_NAME)};
    }
    for (const row of reactions) {
      const message = byId.get(v2Number(row.MESSAGE_ID));
      const count = v2Number(row.REACTION_COUNT);
      const emoji = v2String(row.EMOJI);
      if (!message || !Number.isSafeInteger(count) || count < 1 || !emoji) v2ServerError();
      (message.reactions ??= []).push({emoji,count,reacted_by_me:v2Boolean(row.REACTED_BY_ME)});
    }
  } catch (error) {
    if (!isMissingDirectExtras(error)) throw error;
    // 若仅部分扩展表存在或调用方不允许旧版降级，说明部署不完整，统一返回 503
    if (!allowLegacy || !await hasNoDirectExtrasTable(connection, policy.sql.any_extras_table_present)) {
      v2ServiceUnavailable();
    }
  }
}
