/**
 * 聊天室（群组频道与私聊 DM）数据融合与前端视图模型映射服务。
 *
 * 职责与核心流程：
 * - 提供私聊历史分页与实时增量事件（新增、编辑、墓碑删除）的幂等合并与悬空回复清理；
 * - 将后端 v2 群组、频道、成员、附件与消息 DTO 转换为 `ChatChannelList`/`ChatMessage`/`ChatMemberList` 所需视图结构；
 * - 处理公开媒体 URL 规范化与私有媒体直链透传，避免私聊加密/私有附件被误拼公共 CDN 前缀。
 */
import type {
  Channel,
  ChannelCategory
} from '@/components/ChatChannelList.vue';
import type { ChatMessageType } from '@/components/ChatMessage.vue';
import type { ChatMember } from '@/components/ChatMemberList.vue';
import { normalizePublicMediaUrl, normalizeAvatarUrl } from '@/utils/assets';
import { isPrivateMediaContent } from '@/utils/private-media';
import type {
  V2ChatChannel,
  V2ChatGroup,
  V2ChatMember,
  V2ChatMessage,
  V2DirectConversation,
  V2DirectMessage,
  V2MediaAsset
} from '@/types/v2';

/**
 * 按 `message_id` 去重合并历史私聊消息与增量变更（后写入者覆盖旧版本），
 * 并按 `created_at` 时间戳升序、同时间戳按 `message_id` 升序稳定排序。
 */
export function mergeDirectMessages(
  history: readonly V2DirectMessage[], changes: Iterable<V2DirectMessage>
): V2DirectMessage[] {
  const byId = new Map(history.map(message => [message.message_id, message]));
  for (const message of changes) byId.set(message.message_id, message);
  return [...byId.values()].sort((left, right) =>
    Date.parse(left.created_at) - Date.parse(right.created_at) || left.message_id - right.message_id);
}

/**
 * 协调私聊分页拉取结果、本地保留消息与实时事件缓冲区：
 * - `live` 中值为 `null` 表示该消息已在实时流中被删除（墓碑标记）；
 * - 过滤所有已删消息，同时剥离其他消息中指向已删原消息的 `reply_to` 引用，防止 UI 渲染失效引用预览。
 */
export function reconcileDirectHistory(
  page: readonly V2DirectMessage[], retained: readonly V2DirectMessage[],
  live: ReadonlyMap<number, V2DirectMessage | null>
): V2DirectMessage[] {
  const changes = [...live.values()].filter((message): message is V2DirectMessage => message !== null);
  return mergeDirectMessages(page, [...retained, ...changes])
    .filter(message => live.get(message.message_id) !== null)
    .map(message => message.reply_to && live.get(message.reply_to.message_id) === null ? {...message,reply_to:undefined} : message);
}

/** 聊天侧边栏群组入口视图模型。 */
export interface ChatGroupVM {
  id: number;
  name: string;
  avatar: string;
  canManage: boolean;
  unreadCount: number;
  channelCount: number;
}

/** 将 v2 聊天群组 DTO 映射为侧边栏群组视图模型。 */
export function mapV2ChatGroup(
  group: V2ChatGroup
): ChatGroupVM {
  return {
    id: group.group_id,
    name: group.name,
    avatar: normalizeAvatarUrl(group.avatar_url),
    canManage: group.membership.can_manage,
    unreadCount: group.unread_count,
    channelCount: group.channel_count
  };
}

/** 将 v2 频道 DTO 映射为频道列表组件项（空消息时间归一化为 undefined）。 */
export function mapV2ChatChannel(
  channel: V2ChatChannel
): Channel {
  return {
    id: channel.channel_id,
    name: channel.name,
    type: channel.type,
    isPrivate: channel.is_private,
    unreadCount: channel.unread_count,
    isMuted: channel.is_muted_by_me,
    lastMessage: channel.last_message?.content || undefined,
    lastMessageTime:
      channel.last_message?.created_at || undefined
  };
}

/** 按 `channel.category` 将扁平频道列表聚合为分组目录结构，未指定分类的频道默认归入“文字频道”。 */
export function buildChatChannelCategories(
  channels: V2ChatChannel[]
): ChannelCategory[] {
  const grouped = new Map<string, Channel[]>();
  for (const channel of channels) {
    const key = channel.category || '文字频道';
    const existing = grouped.get(key) ?? [];
    existing.push(mapV2ChatChannel(channel));
    grouped.set(key, existing);
  }

  return Array.from(grouped.entries()).map(
    ([name, items], index) => ({
      id: index + 1,
      name,
      channels: items
    })
  );
}

/** 将群组聊天成员 DTO 映射为成员列表视图模型（非 `online` 统一展示为 `offline`）。 */
export function mapV2ChatMember(
  member: V2ChatMember
): ChatMember {
  return {
    id: member.user_id,
    username: member.username,
    nickname: member.display_name || member.username,
    avatar: normalizeAvatarUrl(member.avatar_url),
    role: member.role,
    status: member.online_status === 'online' ? 'online' : 'offline',
    lastSeenAt: member.last_seen_at
  };
}

/** 从私聊会话的对端参与者构造单人 `ChatMember` 视图模型，用于复用成员展示组件。 */
export function mapV2DirectConversationMember(
  conversation: V2DirectConversation
): ChatMember {
  const participant = conversation.participant;
  return {
    id: participant.user_id,
    username: participant.username,
    nickname: participant.display_name || participant.username,
    avatar: normalizeAvatarUrl(participant.avatar_url),
    role: 'member',
    status:
      participant.online_status === 'online' ? 'online' : 'offline',
    lastSeenAt: participant.last_seen_at
  };
}

/** 将消息附件媒体 DTO 映射为聊天附件项：图片/GIF 归类为 `image`，私有媒体保留原地址不走公开 CDN 规范化。 */
function mapChatAttachment(media: V2MediaAsset): NonNullable<
  ChatMessageType['attachments']
>[number] {
  const isImage =
    media.media_type === 'image' ||
    media.media_type === 'gif';
  return {
    id: media.media_id,
    name: media.file_name,
    url: isPrivateMediaContent(media.media_id, media.public_url)
      ? media.public_url
      : normalizePublicMediaUrl(media.public_url),
    type: isImage ? 'image' : 'file',
    size: media.file_size
  };
}

/**
 * 将群组频道消息 DTO 映射为 `ChatMessageType` 渲染模型。
 * 可选传入 `membersById` 以补全发送者的群内角色标签与在线状态。
 */
export function mapV2ChatMessage(
  message: V2ChatMessage,
  membersById = new Map<number, ChatMember>()
): ChatMessageType {
  const member = membersById.get(message.author.user_id);
  return {
    id: message.message_id,
    channelId: message.channel_id,
    content: message.content,
    type: message.message_type,
    author: {
      id: message.author.user_id,
      username: message.author.username,
      nickname:
        message.author.display_name ||
        message.author.username,
      avatar: normalizeAvatarUrl(message.author.avatar_url),
      role: member?.role,
      // 成员缓存缺失时默认按非离线处理，避免刚发消息者显示异常灰态
      isOnline: member?.status !== 'offline'
    },
    createdAt: message.created_at,
    editedAt: message.edited_at ?? undefined,
    isPinned: message.is_pinned,
    canDelete: message.can_delete,
    canPin: message.can_pin,
    replyTo: message.reply_to
      ? {
          id: message.reply_to.message_id,
          content: message.reply_to.content,
          author: {
            nickname: message.reply_to.author_name
          }
        }
      : undefined,
    reactions: message.reactions.map(reaction => ({
      emoji: reaction.emoji,
      count: reaction.count,
      reacted: reaction.reacted_by_me
    })),
    attachments: message.media.map(mapChatAttachment)
  };
}

/** 将私聊消息 DTO 适配为群组消息结构后复用 `mapV2ChatMessage`（以 `conversation_id` 充当 `channel_id` 且禁用置顶）。 */
export function mapV2DirectMessage(message: V2DirectMessage): ChatMessageType {
  return mapV2ChatMessage({
    ...message,channel_id:message.conversation_id,group_id:0,message_type:'text',
    reply_to:message.reply_to ?? null,media:message.media ?? [],reactions:message.reactions ?? [],
    is_pinned:false,can_pin:false,
  });
}

/**
 * 不可变地按消息 ID 更新列表中的对应消息；若列表尚无该消息则追加并按创建时间升序重排。
 */
export function replaceChatMessage(
  messages: ChatMessageType[],
  next: ChatMessageType
): ChatMessageType[] {
  const index = messages.findIndex(
    message => message.id === next.id
  );
  if (index === -1) {
    return [...messages, next].sort(
      (a, b) =>
        new Date(a.createdAt).getTime() -
        new Date(b.createdAt).getTime()
    );
  }
  const updated = [...messages];
  updated[index] = next;
  return updated;
}
