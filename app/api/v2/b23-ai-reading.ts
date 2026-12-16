// B2.3 AI 阅读辅助与群组知识文档客户端：涵盖 AI 文本翻译、帖子摘要、聊天频道摘要
// 以及群组知识库文档的列表/详情/新建/更新/乐观锁删除，入参与信封校验均由 @/utils/b23-ai-reading 承担。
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

// B2.3 通用请求选项（支持取消长耗时 AI 推理或文档请求）
export interface B23RequestOptions {
  signal?: AbortSignal;
}

// 调用 AI 对指定文本执行目标语言翻译
export async function v2AiTranslateText(
  payload: B23TranslatePayload,
  options: B23RequestOptions = {}
): Promise<B23TranslateResult> {
  const body = validateB23TranslatePayload(payload);
  const envelope = await v2Request<unknown, typeof body>('/ai/translate', {
    method: 'POST',
    body,
    signal: options.signal
  });
  return parseB23TranslateEnvelope(envelope);
}

// 调用 AI 生成指定帖子的内容要点摘要
export async function v2AiSummarizePost(
  postId: number,
  payload: B23PostSummaryPayload = {},
  options: B23RequestOptions = {}
): Promise<B23PostSummaryResult> {
  const body = validateB23PostSummaryPayload(postId, payload);
  const envelope = await v2Request<unknown, typeof body>(
    `/ai/posts/${postId}/summarize`,
    {
      method: 'POST',
      body,
      signal: options.signal
    }
  );
  return parseB23PostSummaryEnvelope(envelope);
}

// 调用 AI 汇总指定聊天频道近期讨论摘要
export async function v2AiDigestChannel(
  channelId: number,
  payload: B23ChannelDigestPayload = {},
  options: B23RequestOptions = {}
): Promise<B23ChannelDigestResult> {
  const body = validateB23ChannelDigestPayload(channelId, payload);
  const envelope = await v2Request<unknown, typeof body>(
    `/ai/chat/channels/${channelId}/digest`,
    {
      method: 'POST',
      body,
      signal: options.signal
    }
  );
  return parseB23ChannelDigestEnvelope(envelope);
}

// 分页查询指定群组下的知识库文档列表
export async function v2ListGroupKnowledgeDocs(
  groupId: number,
  query: B23KnowledgeDocListQuery = {},
  options: B23RequestOptions = {}
): Promise<B23KnowledgeDocListResult> {
  const validated = validateB23KnowledgeDocListQuery(groupId, query);
  const envelope = await v2Request<unknown, never, typeof validated>(
    `/groups/${groupId}/knowledge-docs`,
    {
      query: validated,
      signal: options.signal
    }
  );
  return parseB23KnowledgeDocListEnvelope(envelope);
}

// 在指定群组内新建知识库文档（用于群内 RAG 检索与成员查阅）
export async function v2CreateGroupKnowledgeDoc(
  groupId: number,
  payload: B23KnowledgeDocCreatePayload,
  options: B23RequestOptions = {}
): Promise<B23KnowledgeDocDetail> {
  const body = validateB23KnowledgeDocCreate(groupId, payload);
  const envelope = await v2Request<unknown, typeof body>(
    `/groups/${groupId}/knowledge-docs`,
    {
      method: 'POST',
      body,
      signal: options.signal
    }
  );
  return parseB23KnowledgeDocDetailEnvelope(envelope);
}

// 获取单篇群组知识文档详情，请求前先拦截非法正整数 ID
export async function v2GetGroupKnowledgeDoc(
  groupId: number,
  docId: number,
  options: B23RequestOptions = {}
): Promise<B23KnowledgeDocDetail> {
  if (!isB23SafeId(groupId) || !isB23SafeId(docId)) {
    throw new Error('B23_INVALID_DOC_TARGET');
  }
  const envelope = await v2Request<unknown>(
    `/groups/${groupId}/knowledge-docs/${docId}`,
    { signal: options.signal }
  );
  return parseB23KnowledgeDocDetailEnvelope(envelope);
}

// 增量更新群组知识文档内容或标题（通过 payload 内的 revision 防止覆盖他人修改）
export async function v2UpdateGroupKnowledgeDoc(
  groupId: number,
  docId: number,
  payload: B23KnowledgeDocPatchPayload,
  options: B23RequestOptions = {}
): Promise<B23KnowledgeDocDetail> {
  const body = validateB23KnowledgeDocPatch(groupId, docId, payload);
  const envelope = await v2Request<unknown, typeof body>(
    `/groups/${groupId}/knowledge-docs/${docId}`,
    {
      method: 'PATCH',
      body,
      signal: options.signal
    }
  );
  return parseB23KnowledgeDocDetailEnvelope(envelope);
}

// 携带当前版本号 revision 执行群组知识文档乐观锁删除
export async function v2DeleteGroupKnowledgeDoc(
  groupId: number,
  docId: number,
  revision: number,
  options: B23RequestOptions = {}
): Promise<{ doc_id: number }> {
  const query = validateB23KnowledgeDocDeleteQuery(groupId, docId, revision);
  const envelope = await v2Request<unknown, never, typeof query>(
    `/groups/${groupId}/knowledge-docs/${docId}`,
    {
      method: 'DELETE',
      query,
      signal: options.signal
    }
  );
  return parseB23KnowledgeDocDeleteEnvelope(envelope);
}
