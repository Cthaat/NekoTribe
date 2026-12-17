import { v2Request } from '@/api/v2/client';
import {
  isB23SafeId,
  parseB23ChannelDigestEnvelope,
  parseB23KnowledgeDocDeleteEnvelope,
  parseB23KnowledgeDocDetailEnvelope,
  parseB23KnowledgeDocListEnvelope,
  parseB23PostSummaryEnvelope,
  parseB23TranslateEnvelope,
  validateB23ChannelDigestPayload,
  validateB23KnowledgeDocCreate,
  validateB23KnowledgeDocDeleteQuery,
  validateB23KnowledgeDocListQuery,
  validateB23KnowledgeDocPatch,
  validateB23PostSummaryPayload,
  validateB23TranslatePayload,
  type B23ChannelDigestPayload,
  type B23ChannelDigestResult,
  type B23KnowledgeDocCreatePayload,
  type B23KnowledgeDocDetail,
  type B23KnowledgeDocListQuery,
  type B23KnowledgeDocListResult,
  type B23KnowledgeDocPatchPayload,
  type B23PostSummaryPayload,
  type B23PostSummaryResult,
  type B23TranslatePayload,
  type B23TranslateResult
} from '@/utils/b23-ai-reading';

export interface B23RequestOptions {
  signal?: AbortSignal;
}

export async function v2AiTranslateText(
  payload: B23TranslatePayload,
  options: B23RequestOptions = {}
): Promise<B23TranslateResult> {
  const body = validateB23TranslatePayload(payload);
  const envelope = await v2Request<unknown, typeof body>('/api/v2/ai/translate', {
    method: 'POST',
    body,
    signal: options.signal
  });
  return parseB23TranslateEnvelope(envelope);
}

export async function v2AiSummarizePost(
  postId: number,
  payload: B23PostSummaryPayload = {},
  options: B23RequestOptions = {}
): Promise<B23PostSummaryResult> {
  const body = validateB23PostSummaryPayload(postId, payload);
  const envelope = await v2Request<unknown, typeof body>(
    `/api/v2/ai/posts/${postId}/summarize`,
    {
      method: 'POST',
      body,
      signal: options.signal
    }
  );
  return parseB23PostSummaryEnvelope(envelope);
}

export async function v2AiDigestChannel(
  channelId: number,
  payload: B23ChannelDigestPayload = {},
  options: B23RequestOptions = {}
): Promise<B23ChannelDigestResult> {
  const body = validateB23ChannelDigestPayload(channelId, payload);
  const envelope = await v2Request<unknown, typeof body>(
    `/api/v2/ai/chat/channels/${channelId}/digest`,
    {
      method: 'POST',
      body,
      signal: options.signal
    }
  );
  return parseB23ChannelDigestEnvelope(envelope);
}

export async function v2ListGroupKnowledgeDocs(
  groupId: number,
  query: B23KnowledgeDocListQuery = {},
  options: B23RequestOptions = {}
): Promise<B23KnowledgeDocListResult> {
  const validated = validateB23KnowledgeDocListQuery(groupId, query);
  const envelope = await v2Request<unknown, never, typeof validated>(
    `/api/v2/groups/${groupId}/knowledge-docs`,
    {
      query: validated,
      signal: options.signal
    }
  );
  return parseB23KnowledgeDocListEnvelope(envelope);
}

export async function v2CreateGroupKnowledgeDoc(
  groupId: number,
  payload: B23KnowledgeDocCreatePayload,
  options: B23RequestOptions = {}
): Promise<B23KnowledgeDocDetail> {
  const body = validateB23KnowledgeDocCreate(groupId, payload);
  const envelope = await v2Request<unknown, typeof body>(
    `/api/v2/groups/${groupId}/knowledge-docs`,
    {
      method: 'POST',
      body,
      signal: options.signal
    }
  );
  return parseB23KnowledgeDocDetailEnvelope(envelope);
}

export async function v2GetGroupKnowledgeDoc(
  groupId: number,
  docId: number,
  options: B23RequestOptions = {}
): Promise<B23KnowledgeDocDetail> {
  if (!isB23SafeId(groupId) || !isB23SafeId(docId)) {
    throw new Error('B23_INVALID_DOC_TARGET');
  }
  const envelope = await v2Request<unknown>(
    `/api/v2/groups/${groupId}/knowledge-docs/${docId}`,
    { signal: options.signal }
  );
  return parseB23KnowledgeDocDetailEnvelope(envelope);
}

export async function v2UpdateGroupKnowledgeDoc(
  groupId: number,
  docId: number,
  payload: B23KnowledgeDocPatchPayload,
  options: B23RequestOptions = {}
): Promise<B23KnowledgeDocDetail> {
  const body = validateB23KnowledgeDocPatch(groupId, docId, payload);
  const envelope = await v2Request<unknown, typeof body>(
    `/api/v2/groups/${groupId}/knowledge-docs/${docId}`,
    {
      method: 'PATCH',
      body,
      signal: options.signal
    }
  );
  return parseB23KnowledgeDocDetailEnvelope(envelope);
}

export async function v2DeleteGroupKnowledgeDoc(
  groupId: number,
  docId: number,
  revision: number,
  options: B23RequestOptions = {}
): Promise<{ doc_id: number }> {
  const query = validateB23KnowledgeDocDeleteQuery(groupId, docId, revision);
  const envelope = await v2Request<unknown, never, typeof query>(
    `/api/v2/groups/${groupId}/knowledge-docs/${docId}`,
    {
      method: 'DELETE',
      query,
      signal: options.signal
    }
  );
  return parseB23KnowledgeDocDeleteEnvelope(envelope);
}
