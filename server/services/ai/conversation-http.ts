// AI 会话与消息 HTTP 接口适配层。
// 负责对创建会话、分页列举、读取、删除及消息读写接口的请求体与查询参数进行严格校验，
// 并将业务操作委派给 `conversation-store.ts`，同时将知识库引用转换为对外传输格式。

import { wireKnowledgeCitation } from './knowledge-citations';
import { groupDocsDraftEnabled } from '../../utils/translation-draft';
import { isKnowledgeScope } from './knowledge-scope';
import { getQuery } from 'h3';
import type { H3Event } from 'h3';
import type oracledb from 'oracledb';
import { v2Auth, v2BadRequest, v2Ok, v2Record, v2RouterParam } from '~/server/utils/v2';
import { readBoundedBody } from '../../utils/bounded-body';
import { appendUserMessage, createConversation, deleteConversation, listConversations, listConversationMessages, readConversation } from './conversation-store';
import { hasTooManyAiBodyMembers } from './knowledge-search-body';

/**
 * 读取并校验不超过 1MB 的 JSON 对象请求体。
 * 拒绝非法 UTF-8、重复/超限顶层成员以及包含孤立 UTF-16 代理对的字符串值。
 */
async function readConversationBody(event: H3Event): Promise<Record<string, unknown>> {
  let value: unknown;
  let text: string;
  try {
    const bytes = await readBoundedBody(event.node.req, 1024 * 1024);
    text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    value = JSON.parse(text);
  } catch {
    v2BadRequest('请求体必须是 JSON 对象');
  }
  const body = v2Record(value);
  if (hasTooManyAiBodyMembers(text, Object.keys(body).length) ||
      Object.values(body).some(value => typeof value === 'string' && !value.isWellFormed())) {
    v2BadRequest('请求体必须是 JSON 对象');
  }
  return body;
}

/** 创建新的 AI 会话。 */
export async function create(event: H3Event, connection: oracledb.Connection) {
  v2Auth(event);
  return v2Ok(await createConversation(event, connection, await readConversationBody(event)));
}

/** 分页查询当前用户拥有且仍有访问权限的 AI 会话列表。 */
export async function listOwned(event: H3Event, connection: oracledb.Connection) {
  v2Auth(event);
  const query = getQuery(event);
  const after = query.after_id ?? '';
  const rawLimit = query.limit ?? '20';
  const purpose = query.purpose;
  const knowledgeScope = query.knowledge_scope;
  if (knowledgeScope !== undefined && !isKnowledgeScope(knowledgeScope)) v2BadRequest('会话参数错误');
  if (purpose !== undefined && purpose !== 'knowledge' && purpose !== 'writing' &&
      purpose !== 'group' && purpose !== 'moderation') v2BadRequest('会话用途错误');
  // 群组筛选仅允许用于群运营会话或群知识库会话。
  const rawGroup = query.group_id;
  let groupId: number | undefined;
  if (rawGroup !== undefined) {
    if ((purpose !== 'group' && knowledgeScope !== 'group') || typeof rawGroup !== 'string' || rawGroup.trim() !== rawGroup ||
        !/^[1-9][0-9]{0,15}$/.test(rawGroup) || !Number.isSafeInteger(Number(rawGroup))) v2BadRequest('群组参数错误');
    groupId = Number(rawGroup);
  }
  // 审核目标筛选仅允许在 `purpose=moderation` 时使用，并规范拼接为约定标题键。
  const kind = query.target_type;
  const rawTargetId = query.target_id;
  let targetTitle: string | undefined;
  if (kind !== undefined || rawTargetId !== undefined) {
    if (purpose !== 'moderation' ||
        (kind !== 'post' && kind !== 'comment' && kind !== 'group_post' && kind !== 'group_post_comment') ||
        typeof rawTargetId !== 'string' || rawTargetId.trim() !== rawTargetId ||
        !/^[1-9][0-9]{0,14}$/.test(rawTargetId)) v2BadRequest('审核对象错误');
    targetTitle = `moderation:${kind}:${rawTargetId}`;
  }
  // 校验 UUID v4 游标及 `limit` 范围 `[1, 50]`。
  if (typeof after !== 'string' || (after !== '' && !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(after)) ||
      typeof rawLimit !== 'string' || !/^(0|[1-9][0-9]*)$/.test(rawLimit)) v2BadRequest('分页参数错误');
  const limit = Number(rawLimit);
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > 50) v2BadRequest('分页参数错误');
  return v2Ok(await listConversations(event, connection, after, limit, purpose, groupId, targetTitle, knowledgeScope));
}

/** 读取单条 AI 会话元信息。 */
export async function read(event: H3Event, connection: oracledb.Connection) {
  v2Auth(event);
  return v2Ok(await readConversation(event, connection, v2RouterParam(event, 'id')));
}

/** 删除指定 AI 会话及其关联消息。 */
export async function remove(event: H3Event, connection: oracledb.Connection) {
  v2Auth(event);
  await deleteConversation(event, connection, v2RouterParam(event, 'id'));
  return v2Ok(null);
}

/** 向指定会话追加一条用户消息（请求体仅允许包含 `content` 单字段）。 */
export async function append(event: H3Event, connection: oracledb.Connection) {
  v2Auth(event);
  const body = await readConversationBody(event);
  if (Object.keys(body).length !== 1 || !Object.hasOwn(body, 'content')) v2BadRequest('消息参数错误');
  return v2Ok(await appendUserMessage(event, connection, v2RouterParam(event, 'id'), body.content));
}

/**
 * 分页读取指定会话的历史消息（支持 `after_sequence` 正向与 `before_sequence` 反向互斥游标）。
 * 启用群文档草稿特性时开启只读事务，确保多表引用还原读取同一数据库快照。
 */
export async function list(event: H3Event, connection: oracledb.Connection) {
  v2Auth(event);
  const query = getQuery(event);
  // 解析无前导零的非负安全整数查询参数，超限时抛 400。
  function integer(value: unknown, fallback: number, max: number): number {
    if (value === undefined) return fallback;
    if (typeof value !== 'string' || !/^(0|[1-9][0-9]*)$/.test(value)) v2BadRequest('分页参数错误');
    const number = Number(value);
    if (!Number.isSafeInteger(number) || number > max) v2BadRequest('分页参数错误');
    return number;
  }
  const after = integer(query.after_sequence, 0, 9999999999);
  const before = integer(query.before_sequence, 0, 10000000000);
  const limit = integer(query.limit, 20, 50);
  // 禁止同时指定正向和反向游标，且反向游标必须大于 0。
  if (limit < 1 || (query.before_sequence !== undefined && (before === 0 || query.after_sequence !== undefined))) {
    v2BadRequest('分页参数错误');
  }
  if (groupDocsDraftEnabled()) await connection.execute('SET TRANSACTION READ ONLY');
  const messages = await listConversationMessages(event, connection, v2RouterParam(event, 'id'), after, limit, before);
  // 将内部知识引用结构映射为对外 API 字段格式后返回。
  return v2Ok(messages.map(message=>message.citations
    ? {...message,citations:message.citations.map(wireKnowledgeCitation)} : message));
}
