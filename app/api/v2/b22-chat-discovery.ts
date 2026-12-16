// B2.2 聊天发现与通话记录客户端：提供跨频道全局聊天搜索、频道子线程（Thread）拉取与回复以及个人通话历史查询。
// 所有查询入参与响应信封均委托 @/utils/b22-chat-discovery 完成严格校验与解析。
import { v2Request, v2RequestData } from '@/api/v2/client';
import type { V2ChatMessage, V2CreateChatMessagePayload } from '@/types/v2';
import {
  isPositiveSafeId,
  parseB22CallHistoryEnvelope,
  parseB22GlobalSearchEnvelope,
  parseB22ThreadEnvelope,
  validateB22CallHistoryQuery,
  validateB22GlobalSearchQuery,
  validateB22ThreadQuery,
  type B22ChatGlobalSearchQuery,
  type B22ChatGlobalSearchResult,
  type B22ChatThreadQuery,
  type B22ChatThreadResult,
  type B22OwnCallHistoryQuery,
  type B22OwnCallHistoryResult
} from '@/utils/b22-chat-discovery';

// B2.2 通用请求控制选项（主要用于透传 AbortSignal）
export interface B22RequestOptions {
  signal?: AbortSignal;
}

// 跨有权限频道执行全局聊天消息搜索，先校验查询参数再解析结果信封
export async function v2SearchChatMessagesGlobal(
  query: B22ChatGlobalSearchQuery,
  options: B22RequestOptions = {}
): Promise<B22ChatGlobalSearchResult> {
  const validated = validateB22GlobalSearchQuery(query);
  const envelope = await v2Request<unknown, never, Record<string, string | number>>(
    '/chat/messages/search',
    {
      query: validated,
      signal: options.signal
    }
  );
  return parseB22GlobalSearchEnvelope(envelope);
}

// 分页查询指定频道根消息下的子线程（Thread）回复列表
export async function v2ListChannelMessageThread(
  channelId: number,
  messageId: number,
  query: B22ChatThreadQuery = {},
  options: B22RequestOptions = {}
): Promise<B22ChatThreadResult<V2ChatMessage>> {
  const validated = validateB22ThreadQuery(channelId, messageId, query);
  const envelope = await v2Request<unknown, never, Record<string, string | number>>(
    `/chat/channels/${channelId}/messages/${messageId}/thread`,
    {
      query: validated,
      signal: options.signal
    }
  );
  return parseB22ThreadEnvelope<V2ChatMessage>(envelope);
}

// 子线程回复表单入参（支持纯文本、纯附件或图文组合）
export interface B22ThreadReplyInput {
  content: string;
  media_ids?: number[];
}

// 向指定频道的根消息发送子线程回复：发送前校验目标 ID 合法性及正文/附件至少一项非空
export async function v2CreateChannelThreadReply(
  channelId: number,
  rootMessageId: number,
  payload: B22ThreadReplyInput,
  options: B22RequestOptions = {}
): Promise<V2ChatMessage> {
  if (!isPositiveSafeId(channelId) || !isPositiveSafeId(rootMessageId)) {
    throw new Error('B22_INVALID_THREAD_TARGET');
  }
  const trimmed = payload.content.trim();
  const mediaIds = payload.media_ids ?? [];
  if (!trimmed && mediaIds.length === 0) {
    throw new Error('B22_EMPTY_THREAD_REPLY');
  }
  const body: V2CreateChatMessagePayload & { thread_root_id: number } = {
    content: trimmed,
    media_ids: mediaIds,
    thread_root_id: rootMessageId
  };
  return v2RequestData<V2ChatMessage, V2CreateChatMessagePayload & { thread_root_id: number }>(
    `/chat/channels/${channelId}/messages`,
    {
      method: 'POST',
      body,
      signal: options.signal
    }
  );
}

// 查询当前登录用户参与过的音视频通话历史记录
export async function v2ListOwnCallHistory(
  query: B22OwnCallHistoryQuery = {},
  options: B22RequestOptions = {}
): Promise<B22OwnCallHistoryResult> {
  const validated = validateB22CallHistoryQuery(query);
  const envelope = await v2Request<unknown, never, Record<string, string | number>>(
    '/calls/history',
    {
      query: validated,
      signal: options.signal
    }
  );
  return parseB22CallHistoryEnvelope(envelope);
}
