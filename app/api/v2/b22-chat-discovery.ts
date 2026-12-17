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

export interface B22RequestOptions {
  signal?: AbortSignal;
}

export async function v2SearchChatMessagesGlobal(
  query: B22ChatGlobalSearchQuery,
  options: B22RequestOptions = {}
): Promise<B22ChatGlobalSearchResult> {
  const validated = validateB22GlobalSearchQuery(query);
  const envelope = await v2Request<unknown, never, Record<string, string | number>>(
    '/api/v2/chat/messages/search',
    {
      query: validated,
      signal: options.signal
    }
  );
  return parseB22GlobalSearchEnvelope(envelope);
}

export async function v2ListChannelMessageThread(
  channelId: number,
  messageId: number,
  query: B22ChatThreadQuery = {},
  options: B22RequestOptions = {}
): Promise<B22ChatThreadResult<V2ChatMessage>> {
  const validated = validateB22ThreadQuery(channelId, messageId, query);
  const envelope = await v2Request<unknown, never, Record<string, string | number>>(
    `/api/v2/chat/channels/${channelId}/messages/${messageId}/thread`,
    {
      query: validated,
      signal: options.signal
    }
  );
  return parseB22ThreadEnvelope<V2ChatMessage>(envelope);
}

export interface B22ThreadReplyInput {
  content: string;
  media_ids?: number[];
}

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
    `/api/v2/chat/channels/${channelId}/messages`,
    {
      method: 'POST',
      body,
      signal: options.signal
    }
  );
}

export async function v2ListOwnCallHistory(
  query: B22OwnCallHistoryQuery = {},
  options: B22RequestOptions = {}
): Promise<B22OwnCallHistoryResult> {
  const validated = validateB22CallHistoryQuery(query);
  const envelope = await v2Request<unknown, never, Record<string, string | number>>(
    '/api/v2/calls/history',
    {
      query: validated,
      signal: options.signal
    }
  );
  return parseB22CallHistoryEnvelope(envelope);
}
