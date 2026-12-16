// 群组频道聊天与一对一私聊 V2 API 客户端：覆盖群聊频道 CRUD、消息收发/编辑/置顶/表情反应/已读与静音状态，
// 以及私聊会话/消息/附件校验与双向已读游标同步；对核心列表与变更回执均执行前端不变量校验。
import { confirmedChannelMute } from '@/utils/chat-channel-mute';
import { isPrivateMediaContent } from '@/utils/private-media';
import {
  toV2PagedResult,
  v2Request,
  v2RequestData,
  type V2QueryParams
} from './client';
import type {
  V2ChatChannel,
  V2ChatChannelMuteData,
  V2ChatGroup,
  V2ChatMember,
  V2ChatMessage,
  V2ChatMessagePinPayload,
  V2ChatReadStatusData,
  V2ChatReactionPayload,
  V2CreateChatChannelPayload,
  V2CreateChatMessagePayload,
  V2CreateDirectConversationPayload,
  V2CreateDirectMessagePayload,
  V2DirectConversation,
  V2DirectMessage,
  V2DirectReadStatus,
  V2PagedResult,
  V2UpdateChatChannelPayload,
  V2ApiResponse,
  V2UpdateChatMessagePayload
} from '@/types/v2';

// 聊天相关接口通用分页参数
export interface V2ChatPageQuery extends V2QueryParams {
  page?: number;
  page_size?: number;
}

// 聊天历史消息筛选条件（关键字、发送者与时间范围）
export interface ChatMessageFilters {
  q?: string;
  sender_id?: number;
  start_at?: string;
  end_at?: string;
}

export interface V2ChatMessageListQuery extends V2ChatPageQuery, ChatMessageFilters {}

// 分页获取当前用户可访问的聊天群组列表
export async function v2ListChatGroups(
  query: V2ChatPageQuery = {}
): Promise<V2PagedResult<V2ChatGroup>> {
  const response = await v2Request<
    V2ChatGroup[],
    undefined,
    V2ChatPageQuery
  >('/api/v2/chat/groups', {
    method: 'GET',
    query
  });
  return toV2PagedResult(response);
}

// 获取指定群组下的全部频道，并校验归属群组一致且 channel_id 无重复
export async function v2ListChatChannels(
  groupId: number
): Promise<V2ChatChannel[]> {
  const channels = await v2RequestData<V2ChatChannel[]>(
    `/api/v2/chat/groups/${groupId}/channels`,
    { method: 'GET' }
  );
  if (!Array.isArray(channels)) throw new Error('Invalid chat channel list');
  const ids = new Set<number>();
  for (const channel of channels) {
    if (!channel || channel.group_id !== groupId ||
        !Number.isSafeInteger(channel.channel_id) || channel.channel_id <= 0 ||
        ids.has(channel.channel_id)) {
      throw new Error('Invalid chat channel list');
    }
    ids.add(channel.channel_id);
  }
  return channels;
}

// 在群组内新建聊天频道，并校验返回频道的群组归属与正整数主键
export async function v2CreateChatChannel(
  groupId: number,
  payload: V2CreateChatChannelPayload
): Promise<V2ChatChannel> {
  const channel = await v2RequestData<
    V2ChatChannel,
    V2CreateChatChannelPayload
  >(`/api/v2/chat/groups/${groupId}/channels`, {
    method: 'POST',
    body: payload
  });
  if (!channel || channel.group_id !== groupId ||
      !Number.isSafeInteger(channel.channel_id) || channel.channel_id <= 0) {
    throw new Error('Invalid chat channel create response');
  }
  return channel;
}

// 更新频道名称、话题或排序等配置，并核对返回频道 ID 一致性
export async function v2UpdateChatChannel(
  channelId: number,
  payload: V2UpdateChatChannelPayload
): Promise<V2ChatChannel> {
  const channel = await v2RequestData<
    V2ChatChannel,
    V2UpdateChatChannelPayload
  >(`/api/v2/chat/channels/${channelId}`, {
    method: 'PATCH',
    body: payload
  });
  if (!channel || channel.channel_id !== channelId ||
      !Number.isSafeInteger(channel.group_id) || channel.group_id <= 0) {
    throw new Error('Invalid chat channel update response');
  }
  return channel;
}

// 删除指定频道并严格核对删除信封的 code、message 与空 data/meta
export async function v2DeleteChatChannel(
  channelId: number
): Promise<void> {
  const response = await v2Request<null>(
    `/api/v2/chat/channels/${channelId}`,
    { method: 'DELETE' }
  );
  if (!response || response.code !== 200 || response.message !== 'chat channel deleted' ||
      response.data !== null || response.meta !== null) {
    throw new Error('Invalid chat channel delete response');
  }
}

// 获取群组聊天成员清单（用于成员侧边栏及 @ 提及补全）
export async function v2ListChatMembers(
  groupId: number
): Promise<V2ChatMember[]> {
  return await v2RequestData<V2ChatMember[]>(
    `/api/v2/chat/groups/${groupId}/members`,
    { method: 'GET' }
  );
}

// 分页读取频道历史消息，校验分页元数据、频道归属、未删除标记及 message_id 去重
export async function v2ListChatMessages(
  channelId: number,
  query: V2ChatMessageListQuery = {}
): Promise<V2PagedResult<V2ChatMessage>> {
  const response = await v2Request<
    V2ChatMessage[],
    undefined,
    V2ChatMessageListQuery
  >(`/api/v2/chat/channels/${channelId}/messages`, {
    method: 'GET',
    query
  });
  const invalid = new Error('Invalid channel message history response');
  requireChatPage(response, query, invalid);
  const ids = new Set<number>();
  for (const message of response.data) {
    if (!message || message.channel_id !== channelId ||
        !Number.isSafeInteger(message.message_id) || message.message_id <= 0 ||
        !Number.isSafeInteger(message.group_id) || message.group_id <= 0 ||
        message.is_deleted !== false || ids.has(message.message_id)) {
      throw invalid;
    }
    ids.add(message.message_id);
  }
  return toV2PagedResult(response);
}

// 向指定群组频道发送一条新消息
export async function v2CreateChatMessage(
  channelId: number,
  payload: V2CreateChatMessagePayload
): Promise<V2ChatMessage> {
  return await v2RequestData<
    V2ChatMessage,
    V2CreateChatMessagePayload
  >(`/api/v2/chat/channels/${channelId}/messages`, {
    method: 'POST',
    body: payload
  });
}

// 删除指定频道消息并严格断言删除回执信封
export async function v2DeleteChatMessage(
  messageId: number
): Promise<void> {
  const response = await v2Request<null>(
    `/api/v2/chat/messages/${messageId}`,
    { method: 'DELETE' }
  );
  if (!response || response.code !== 200 || response.message !== 'chat message deleted' ||
      response.data !== null || response.meta !== null) {
    throw new Error('Invalid chat message delete response');
  }
}

// 编辑频道消息正文，并验证回执消息体与裁剪后的新内容一致
export async function v2UpdateChatMessage(
  messageId: number,
  payload: V2UpdateChatMessagePayload
): Promise<V2ChatMessage> {
  const message = await v2RequestData<
    V2ChatMessage,
    V2UpdateChatMessagePayload
  >(`/api/v2/chat/messages/${messageId}`, {
    method: 'PATCH',
    body: payload
  });
  if (!validChatMessageMutation(messageId, message) ||
      message.content !== payload.content.trim()) {
    throw new Error('Invalid chat message edit response');
  }
  return message;
}

// 置顶或取消置顶频道消息，并校验回执中的 is_pinned 已切换为目标值
export async function v2SetChatMessagePinStatus(
  messageId: number,
  payload: V2ChatMessagePinPayload
): Promise<V2ChatMessage> {
  const message = await v2RequestData<
    V2ChatMessage,
    V2ChatMessagePinPayload
  >(`/api/v2/chat/messages/${messageId}/pin-status`, {
    method: 'PUT',
    body: payload
  });
  if (!validChatMessageMutation(messageId, message) || message.is_pinned !== payload.is_pinned) {
    throw new Error('Invalid chat message pin response');
  }
  return message;
}

// 频道消息变更接口共用的基础回执守卫：确认消息 ID 匹配、未被软删且频道/群组主键合法
function validChatMessageMutation(messageId: number, message: V2ChatMessage | null): boolean {
  return !!message && message.message_id === messageId && message.is_deleted === false &&
    Number.isSafeInteger(message.channel_id) && message.channel_id > 0 &&
    Number.isSafeInteger(message.group_id) && message.group_id > 0;
}

// 为频道消息添加表情反应
export async function v2CreateChatReaction(
  messageId: number,
  payload: V2ChatReactionPayload
): Promise<V2ChatMessage> {
  return await setChatReaction(messageId, payload, true);
}

// 取消自己对频道消息的某项表情反应
export async function v2DeleteChatReaction(
  messageId: number,
  payload: V2ChatReactionPayload
): Promise<V2ChatMessage> {
  return await setChatReaction(messageId, payload, false);
}

// 添加/移除频道消息表情反应的内部实现：校验返回表情聚合列表无重复、计数为正且目标表情的 reacted_by_me 与操作方向一致
async function setChatReaction(
  messageId: number, payload: V2ChatReactionPayload, reacted: boolean
): Promise<V2ChatMessage> {
  const message = await v2RequestData<
    V2ChatMessage,
    V2ChatReactionPayload
  >(`/api/v2/chat/messages/${messageId}/reactions`, {
    method: reacted ? 'POST' : 'DELETE',
    body: payload
  });
  if (!validChatMessageMutation(messageId, message) || !Array.isArray(message.reactions)) {
    throw new Error('Invalid chat reaction response');
  }
  const emojis = new Set<string>();
  for (const reaction of message.reactions) {
    if (!reaction || typeof reaction.emoji !== 'string' || !reaction.emoji ||
        emojis.has(reaction.emoji) || !Number.isSafeInteger(reaction.count) || reaction.count <= 0 ||
        typeof reaction.reacted_by_me !== 'boolean') {
      throw new Error('Invalid chat reaction response');
    }
    emojis.add(reaction.emoji);
  }
  const target = message.reactions.find(reaction => reaction.emoji === payload.emoji.trim());
  if ((target?.reacted_by_me ?? false) !== reacted) throw new Error('Invalid chat reaction response');
  return message;
}

// 上报群组频道已读消息游标（不传或传 null 时由后端按最新消息置为已读）
export async function v2SetChatReadStatus(
  channelId: number,
  lastReadMessageId?: number | null
): Promise<V2ChatReadStatusData> {
  return await v2RequestData<
    V2ChatReadStatusData,
    { last_read_message_id?: number | null }
  >(`/api/v2/chat/channels/${channelId}/read-status`, {
    method: 'PUT',
    body: { last_read_message_id: lastReadMessageId }
  });
}

// 切换群组频道免打扰静音状态，并借助 confirmedChannelMute 校验回执中的实际持久化值
export async function v2SetChatChannelMuteStatus(
  channelId: number,
  isMuted: boolean,
  signal?: AbortSignal
): Promise<V2ChatChannelMuteData> {
  const receipt = await v2RequestData<
    unknown,
    { is_muted: boolean }
  >(`/api/v2/chat/channels/${channelId}/mute-status`, {
    method: 'PUT',
    body: { is_muted: isMuted },
    signal
  });
  return { channel_id: channelId, is_muted: confirmedChannelMute(channelId, receipt) };
}

interface DirectConversationListQuery extends V2ChatPageQuery {
  conversation_id?: number;
}

// 校验聊天列表响应的分页信封不变量：页码/页大小需与请求值一致、总数非负且当前页条数不越界
function requireChatPage<T>(response: V2ApiResponse<T[]>, query: V2ChatPageQuery, error: Error): void {
  const meta = response?.meta;
  if (response?.code !== 200 || !Array.isArray(response.data) ||
      meta?.page !== (query.page ?? 1) || meta?.page_size !== (query.page_size ?? 20) ||
      !Number.isSafeInteger(meta?.total) || (meta?.total ?? -1) < 0 ||
      typeof meta?.has_next !== 'boolean' || response.data.length > (meta.page_size ?? 0)) {
    throw error;
  }
}

// 分页查询当前用户的私聊会话列表（可按 conversation_id 精确过滤），校验去重、参与方及未读计数
export async function v2ListDirectConversations(
  query: DirectConversationListQuery = {}
): Promise<V2PagedResult<V2DirectConversation>> {
  const response = await v2Request<
    V2DirectConversation[],
    undefined,
    DirectConversationListQuery
  >('/api/v2/chat/direct-conversations', {
    method: 'GET',
    query
  });
  const invalid = new Error('Invalid direct conversation list response');
  requireChatPage(response, query, invalid);
  const ids = new Set<number>();
  for (const conversation of response.data) {
    if (!conversation || !Number.isSafeInteger(conversation.conversation_id) || conversation.conversation_id <= 0 ||
        ids.has(conversation.conversation_id) ||
        (query.conversation_id !== undefined && conversation.conversation_id !== query.conversation_id) ||
        !conversation.participant || !Number.isSafeInteger(conversation.participant.user_id) || conversation.participant.user_id <= 0 ||
        !Number.isSafeInteger(conversation.unread_count) || conversation.unread_count < 0) {
      throw invalid;
    }
    ids.add(conversation.conversation_id);
  }
  return toV2PagedResult(response);
}

// 发起或复用与目标用户的私聊会话，校验返回会话的对端用户 ID 与请求一致
export async function v2CreateDirectConversation(
  payload: V2CreateDirectConversationPayload
): Promise<V2DirectConversation> {
  const conversation = await v2RequestData<
    V2DirectConversation,
    V2CreateDirectConversationPayload
  >('/api/v2/chat/direct-conversations', {
    method: 'POST',
    body: payload
  });
  if (!conversation || !Number.isSafeInteger(conversation.conversation_id) ||
      conversation.conversation_id <= 0 ||
      conversation.participant?.user_id !== payload.target_user_id) {
    throw new Error('Invalid direct conversation response');
  }
  return conversation;
}

// 私聊消息结构守卫：校验所属会话、作者、未删除状态、私有媒体附件约束（上限 32、无重复、无公开缩略图且走私有媒体路径）、引用回复与表情结构
export function isDirectMessageForConversation(
  conversationId: number | undefined,
  message: V2DirectMessage | undefined
): message is V2DirectMessage {
  return !!message && Number.isSafeInteger(conversationId) && message.conversation_id === conversationId &&
    message.conversation_id > 0 && Number.isSafeInteger(message.message_id) && message.message_id > 0 &&
    !!message.author && Number.isSafeInteger(message.author.user_id) && message.author.user_id > 0 &&
    typeof message.content === 'string' && typeof message.created_at === 'string' && message.is_deleted === false &&
    (message.media === undefined || (Array.isArray(message.media) && message.media.length <= 32 &&
      new Set(message.media.map(asset=>asset?.media_id)).size === message.media.length &&
      message.media.every(asset=>asset && typeof asset.file_name === 'string' && asset.thumbnail_url === null &&
        isPrivateMediaContent(asset.media_id,asset.public_url)))) &&
    (message.reply_to == null || (Number.isSafeInteger(message.reply_to.message_id) && message.reply_to.message_id > 0 &&
      typeof message.reply_to.content === 'string' && typeof message.reply_to.author_name === 'string')) &&
    (message.reactions === undefined || (Array.isArray(message.reactions) &&
      message.reactions.every(reaction=>reaction && typeof reaction.emoji === 'string' && reaction.emoji.length > 0 &&
        Number.isSafeInteger(reaction.count) && reaction.count > 0 && typeof reaction.reacted_by_me === 'boolean')));
}

// 分页查询指定私聊会话的历史消息（可选 mark_read 顺带推进已读）
export async function v2ListDirectMessages(
  conversationId: number,
  query: V2ChatMessageListQuery & { mark_read?: boolean } = {}
): Promise<V2PagedResult<V2DirectMessage>> {
  const response = await v2Request<
    V2DirectMessage[],
    undefined,
    V2ChatPageQuery
  >(
    `/api/v2/chat/direct-conversations/${conversationId}/messages`,
    {
      method: 'GET',
      query
    }
  );
  const invalid = new Error('Invalid direct message history response');
  requireChatPage(response, query, invalid);
  const ids = new Set<number>();
  for (const message of response.data) {
    if (!isDirectMessageForConversation(conversationId, message) || ids.has(message.message_id)) {
      throw invalid;
    }
    ids.add(message.message_id);
  }
  return toV2PagedResult(response);
}

// 读取或推进私聊已读游标的统一实现：更新时断言返回的己方已读游标不回退于提交的 messageId
async function directReadStatus(conversationId: number, messageId?: number): Promise<V2DirectReadStatus> {
  const status = await v2RequestData<V2DirectReadStatus, {last_read_message_id:number}>(
    `/api/v2/chat/direct-conversations/${conversationId}/read-status`,
    messageId === undefined ? { method: 'GET' } : { method: 'PUT', body: { last_read_message_id: messageId } },
  );
  const validCursor = (value: number | null) => value === null || Number.isSafeInteger(value) && value > 0;
  if (!status || status.conversation_id !== conversationId || !validCursor(status.last_read_message_id) ||
      !validCursor(status.participant_last_read_message_id) || !Number.isSafeInteger(status.unread_count) || status.unread_count < 0 ||
      messageId !== undefined && (status.last_read_message_id ?? 0) < messageId) throw new Error('Invalid direct read status');
  return status;
}

// 查询私聊会话中双方已读游标与当前未读数
export function v2GetDirectReadStatus(conversationId: number): Promise<V2DirectReadStatus> {
  return directReadStatus(conversationId);
}

// 上报并推进当前私聊会话的己方已读游标至 messageId
export function v2SetDirectReadStatus(conversationId: number, messageId: number): Promise<V2DirectReadStatus> {
  return directReadStatus(conversationId, messageId);
}

// 发送一条私聊消息，并严格核对回执正文、媒体附件顺序与引用回复目标与发送入参完全一致
export async function v2CreateDirectMessage(
  conversationId: number,
  payload: V2CreateDirectMessagePayload,
  signal?: AbortSignal
): Promise<V2DirectMessage> {
  const message = await v2RequestData<
    V2DirectMessage,
    V2CreateDirectMessagePayload
  >(
    `/api/v2/chat/direct-conversations/${conversationId}/messages`,
    {
      method: 'POST',
      body: payload,
      signal
    }
  );
  const expectedMedia = payload.media_ids ?? [];
  if (!isDirectMessageForConversation(conversationId,message) || message.content !== (payload.content ?? '').trim() ||
      expectedMedia.length !== (message.media?.length ?? 0) ||
      expectedMedia.some((id,index)=>message.media?.[index]?.media_id !== id) ||
      (message.reply_to?.message_id ?? null) !== (payload.reply_to_message_id ?? null)) {
    throw new Error('Invalid direct message response');
  }
  return message;
}

// 按消息 ID 拉取单条私聊消息详情（常用于 WS 推送补齐或引用定位）
export async function v2ReadDirectMessage(conversationId:number,messageId:number,signal?:AbortSignal) {
  const message = await v2RequestData<V2DirectMessage>(
    `/api/v2/chat/direct-conversations/${conversationId}/messages/${messageId}`,{signal},
  );
  if (!isDirectMessageForConversation(conversationId,message) || message.message_id !== messageId) throw new Error('Invalid direct message receipt');
  return message;
}

// 添加或移除私聊消息上的表情反应，并校验回执中的 reacted_by_me 与预期一致
export async function v2SetDirectMessageReaction(conversationId:number,messageId:number,emoji:string,reacted:boolean) {
  const message = await v2RequestData<V2DirectMessage,{emoji:string}>(
    `/api/v2/chat/direct-conversations/${conversationId}/messages/${messageId}/reactions`,
    {method:reacted ? 'POST' : 'DELETE',body:{emoji}},
  );
  if (!isDirectMessageForConversation(conversationId,message) || message.message_id !== messageId ||
      !!message.reactions?.find(item=>item.emoji===emoji)?.reacted_by_me !== reacted) {
    throw new Error('Invalid direct reaction receipt');
  }
  return message;
}

// 删除指定私聊消息，断言服务端返回空载荷回执
export async function v2DeleteDirectMessage(conversationId: number, messageId: number): Promise<void> {
  const data = await v2RequestData<null>(
    `/api/v2/chat/direct-conversations/${conversationId}/messages/${messageId}`,
    {method: 'DELETE'}
  );
  if (data !== null) throw new Error('Invalid direct message delete receipt');
}
