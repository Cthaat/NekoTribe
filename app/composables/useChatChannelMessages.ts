import { shallowReactive, watch } from 'vue';
import { toast } from 'vue-sonner';
import type { ChatMessageType } from '@/components/ChatMessage.vue';
import {
  v2CreateChatMessage, v2CreateChatReaction, v2DeleteChatMessage, v2DeleteChatReaction,
  v2ListChatChannels, v2ListChatMessages, v2SetChatChannelMuteStatus, v2SetChatMessagePinStatus,
  v2UpdateChatMessage
} from '@/api/v2';
import type { ChatMessageFilters } from '@/api/v2/chat';
import { buildChatChannelCategories, mapV2ChatMessage, replaceChatMessage } from '@/services/chat';
import type { V2ChatMessage } from '@/types/v2';
import { displayedChatCursor } from '@/utils/chat-channel-read';
import { isPrivateMediaContent } from '@/utils/private-media';
import type { ChatState } from '@/composables/useChatState';
import type { ChatUnreadReconcile } from '@/composables/useChatUnreadReconcile';

export type ChatChannelMessages = ReturnType<typeof useChatChannelMessages>;

export function useChatChannelMessages(state: ChatState, unread: ChatUnreadReconcile) {
  const {
    t, preferenceStore, b13Upload, realtime, app, activeGroup, channelCategories, activeChannel,
    messages, isLoadingMessages, failedMessageLoad, isSending, channelComposerRevision,
    messagePage, hasMoreMessages, channelSearch, currentUserId, channelTyping,
    canSendActiveChannel, isDirectMessageStandalone, membersById, allChannels,
    b22DiscoveryEnabled, b22ThreadRootMessageId, uploads, uploadAttachments
  } = state;
  const { captureChatOwner, isVisibleChannel, scheduleChannelRead, acknowledgeHistory } = unread;

  let messageRequest = 0;
  let liveChannelChanges: Map<number, ChatMessageType | null> | null = null;
  const pendingChannelReactions = new Set<number>();

  function upsertMessage(message: ChatMessageType): void {
    if (liveChannelChanges?.get(message.id) === null) return;
    liveChannelChanges?.set(message.id, message);
    messages.value = replaceChatMessage(messages.value, message);
  }

  function removeChannelMessage(messageId: number): void {
    liveChannelChanges?.set(messageId, null);
    messages.value = messages.value.filter(message => message.id !== messageId);
  }

  function updateChannelPreview(
    rawMessage: V2ChatMessage,
    isActiveChannel: boolean
  ): void {
    for (const category of channelCategories.value) {
      const channel = category.channels.find(
        item => item.id === rawMessage.channel_id
      );
      if (!channel) continue;

      channel.lastMessage =
        rawMessage.content ||
        (rawMessage.media.length > 0
          ? t('chat.message.attachmentPreview')
          : '');
      channel.lastMessageTime = rawMessage.created_at;
      if (!isActiveChannel) {
        channel.unreadCount = (channel.unreadCount ?? 0) + 1;
      }
      break;
    }
  }

  function refreshVisibleChannel(): void {
    const channelId = activeChannel.value?.id;
    if (channelId && messagePage.value === 1 && isVisibleChannel(channelId)) {
      void app.runWithContext(() => loadMessages(channelId));
    }
  }

  async function loadMessages(
    channelId: number,
    reset = true
  ): Promise<void> {
    if (isLoadingMessages.value && !reset) return;
    const request = ++messageRequest;
    const ownsPage = captureChatOwner();
    const query = channelSearch.value;
    const current = () => ownsPage() && request === messageRequest &&
      activeChannel.value?.id === channelId && channelSearch.value === query;
    const changes = new Map<number, ChatMessageType | null>();
    liveChannelChanges = changes;
    isLoadingMessages.value = true;
    failedMessageLoad.value = null;
    try {
      const page = reset ? 1 : messagePage.value + 1;
      const result = await v2ListChatMessages(channelId, {
        page,
        page_size: 50,
        ...query,
      });
      if (!current()) return;
      const mapped = result.items.map(message =>
        mapV2ChatMessage(message, membersById.value)
      );
      const displayedIds = new Set(messages.value.map(message => message.id));
      let next = reset ? mapped : [
        ...mapped.filter(message => !displayedIds.has(message.id)),
        ...messages.value
      ];
      for (const [id, change] of changes) {
        next = change === null ? next.filter(message => message.id !== id) : replaceChatMessage(next, change);
      }
      messages.value = next;
      messagePage.value = page;
      hasMoreMessages.value = result.meta?.has_next ?? false;
      if (reset && !query) {
        const cursor = displayedChatCursor(next);
        acknowledgeHistory(channelId, cursor, current);
      }
    } catch {
      if (current()) failedMessageLoad.value = reset;
    } finally {
      if (liveChannelChanges === changes) liveChannelChanges = null;
      if (ownsPage() && request === messageRequest) {
        isLoadingMessages.value = false;
        scheduleChannelRead();
      }
    }
  }

  function retryChannelHistory(): void {
    const channelId = activeChannel.value?.id;
    const reset = failedMessageLoad.value;
    if (channelId === undefined || reset === null || isLoadingMessages.value) return;
    void app.runWithContext(() => loadMessages(channelId, reset));
  }

  async function handleSendMessage(
    content: string,
    attachments: File[] = [],
    replyToMessageId?: number
  ): Promise<boolean> {
    if (
      !activeChannel.value ||
      channelSearch.value !== null ||
      isSending.value ||
      !canSendActiveChannel.value
    ) {
      return false;
    }
    channelTyping.stop();
    const channelId = activeChannel.value.id;
    const actorId = currentUserId.value;
    const revision = channelComposerRevision.value;
    const authRevision = preferenceStore.authRevision();
    const ownsPage = captureChatOwner();
    const current = () => ownsPage() && channelComposerRevision.value === revision;
    const upload = new AbortController();
    uploads.channel = upload;
    isSending.value = true;
    try {
      const mediaIds = await uploadAttachments(attachments, authRevision, upload.signal, current);
      if (uploads.channel === upload) uploads.channel = null;
      if (!mediaIds || !current()) return false;
      const created = await app.runWithContext(() => v2CreateChatMessage(
        channelId,
        {
          content,
          media_ids: mediaIds,
          reply_to_message_id: replyToMessageId ?? null
        }
      ));
      if (!current()) return false;
      if (!created || created.channel_id !== channelId || created.author?.user_id !== actorId ||
          !Number.isSafeInteger(created.message_id) || created.message_id <= 0 ||
          !Array.isArray(created.media) || created.media.length !== mediaIds.length ||
          mediaIds.some(id => !created.media.some(media =>
            media.media_id === id && isPrivateMediaContent(id, media.public_url)))) {
        throw new Error('INVALID_CHAT_SEND_RECEIPT');
      }
      if (!channelSearch.value) upsertMessage(mapV2ChatMessage(created, membersById.value));
      updateChannelPreview(created, true);
      for (const file of attachments) uploads.files.delete(file);
      toast.success(t('chat.feedback.sent'));
      return true;
    } catch {
      if (current()) toast.error(t('chat.feedback.sendFailed'));
      return false;
    } finally {
      if (uploads.channel === upload) uploads.channel = null;
      if (channelComposerRevision.value === revision) isSending.value = false;
      if (b13Upload.activeProgress.value?.stage === 'completed') b13Upload.resetProgress();
    }
  }

  async function handleReact(
    messageId: number,
    emoji: string
  ): Promise<void> {
    const scope = captureChannelMessageWrite();
    const message = messages.value.find(item => item.id === messageId);
    if (!scope.current() || !message || pendingChannelReactions.has(messageId)) return;
    const reacted = message.reactions?.some(
      reaction => reaction.emoji === emoji && reaction.reacted
    );
    pendingChannelReactions.add(messageId);
    try {
      const updated = reacted
        ? await v2DeleteChatReaction(messageId, { emoji })
        : await v2CreateChatReaction(messageId, { emoji });
      if (!scope.current()) return;
      if (!scope.confirms(updated)) throw new Error('Unexpected chat reaction scope');
      const visible = messages.value.find(item => item.id === messageId);
      if (visible) {
        const reactions = mapV2ChatMessage(updated, membersById.value).reactions;
        upsertMessage({ ...visible, reactions });
      }
    } catch {
      if (scope.current()) toast.error(t('chat.feedback.reactionFailed'));
    } finally {
      if (scope.current()) pendingChannelReactions.delete(messageId);
    }
  }

  async function handleDeleteMessage(
    messageId: number
  ): Promise<void> {
    const scope = captureChannelMessageWrite();
    if (!scope.current() || !messages.value.some(message => message.id === messageId)) return;
    try {
      await v2DeleteChatMessage(messageId);
      if (!scope.current()) return;
      removeChannelMessage(messageId);
      toast.success(t('chat.feedback.deleted'));
      void refreshChannels().catch(() => undefined);
    } catch {
      if (scope.current()) toast.error(t('chat.feedback.deleteFailed'));
    }
  }

  function captureChannelMessageWrite() {
    const owner = captureChatOwner();
    const revision = channelComposerRevision.value;
    const groupId = activeGroup.value?.id;
    const channelId = activeChannel.value?.id;
    const current = () => owner() && channelId !== undefined && groupId !== undefined &&
      revision === channelComposerRevision.value && activeGroup.value?.id === groupId &&
      activeChannel.value?.id === channelId;
    const confirms = (message: V2ChatMessage) => message.channel_id === channelId && message.group_id === groupId;
    return { current, confirms };
  }

  async function handleEditMessage(
    message: ChatMessageType
  ): Promise<void> {
    const scope = captureChannelMessageWrite();
    if (!import.meta.client || !scope.current() || message.author.id !== currentUserId.value ||
        message.type !== 'text') return;
    const content = window
      .prompt(t('chat.prompts.messageContent'), message.content)
      ?.trim();
    if (!content || content === message.content) return;

    try {
      const updated = await v2UpdateChatMessage(message.id, {
        content
      });
      if (!scope.current()) return;
      if (!scope.confirms(updated)) throw new Error('Unexpected chat message scope');
      const visible = messages.value.find(item => item.id === message.id);
      if (!visible) return;
      const result = mapV2ChatMessage(updated, membersById.value);
      upsertMessage({ ...visible, content: result.content, editedAt: result.editedAt });
      toast.success(t('chat.feedback.messageUpdated'));
    } catch {
      if (scope.current()) toast.error(t('chat.feedback.updateMessageFailed'));
    }
  }

  async function handlePinMessage(messageId: number): Promise<void> {
    const scope = captureChannelMessageWrite();
    const message = messages.value.find(
      message => message.id === messageId
    );
    if (!scope.current() || !message?.canPin) return;

    try {
      const updated = await v2SetChatMessagePinStatus(messageId, {
        is_pinned: !message.isPinned
      });
      if (!scope.current()) return;
      if (!scope.confirms(updated)) throw new Error('Unexpected chat message scope');
      const visible = messages.value.find(item => item.id === messageId);
      if (!visible) return;
      upsertMessage({ ...visible, isPinned: updated.is_pinned });
      toast.success(
        updated.is_pinned
          ? t('chat.feedback.pinned')
          : t('chat.feedback.unpinned')
      );
    } catch {
      if (scope.current()) toast.error(t('chat.feedback.pinFailed'));
    }
  }

  function handleSearch(filters: ChatMessageFilters | null): void {
    if (!filters && !channelSearch.value) return;
    channelSearch.value = filters;
    if (filters) channelTyping.stop();
    const channelId = activeChannel.value?.id;
    if (channelId !== undefined) void loadMessages(channelId);
  }

  function handleLoadMore(): void {
    if (!activeChannel.value || !hasMoreMessages.value || failedMessageLoad.value !== null) return;
    void loadMessages(activeChannel.value.id, false);
  }

  function handleOpenMessageThread(message: ChatMessageType): void {
    if (!b22DiscoveryEnabled.value || !activeChannel.value) return;
    b22ThreadRootMessageId.value = message.id;
  }

  function handleThreadReplied(created: V2ChatMessage): void {
    if (
      !activeChannel.value ||
      created.channel_id !== activeChannel.value.id ||
      channelSearch.value !== null
    ) {
      return;
    }
    upsertMessage(mapV2ChatMessage(created, membersById.value));
  }

  watch([() => activeChannel.value?.id, channelSearch, realtime.ownerRevision], () => {
    messageRequest++;
    liveChannelChanges = null;
    isLoadingMessages.value = false;
    failedMessageLoad.value = null;
    messages.value = [];
    messagePage.value = 1;
    hasMoreMessages.value = false;
  }, { flush: 'sync' });

  watch([
    () => activeChannel.value?.id,
    isDirectMessageStandalone,
    realtime.ownerRevision,
    currentUserId,
    () => preferenceStore.preferences.authSession?.sessionId
  ], () => {
    channelComposerRevision.value++;
    pendingChannelReactions.clear();
    uploads.channel?.abort();
    uploads.channel = null;
    uploads.files = new WeakMap();
    isSending.value = false;
  }, { flush: 'sync' });

  const muteRequests = shallowReactive(new Map<number, AbortController>());
  const confirmedMutes = new Map<number, { muted: boolean; revision: number }>();
  let muteRevision = 0;
  let channelsRequest = 0;
  const isMutePending = (channelId: number) => muteRequests.has(channelId);

  async function refreshChannels(
    preferredChannelId?: number
  ): Promise<void> {
    if (!activeGroup.value) return;
    const groupId = activeGroup.value.id;
    const current = captureChatOwner();
    const request = ++channelsRequest;
    const observedMuteRevision = muteRevision;
    const channels = await v2ListChatChannels(groupId);
    if (!current() || activeGroup.value?.id !== groupId || request !== channelsRequest) return;
    channelCategories.value = buildChatChannelCategories(channels);
    for (const channel of allChannels()) {
      const confirmed = confirmedMutes.get(channel.id);
      if (confirmed && confirmed.revision > observedMuteRevision) channel.isMuted = confirmed.muted;
    }

    const availableChannels = allChannels().filter(
      channel =>
        channel.type === 'text' ||
        channel.type === 'announcement'
    );
    const nextChannel =
      availableChannels.find(
        channel => channel.id === preferredChannelId
      ) ??
      availableChannels.find(
        channel => channel.id === activeChannel.value?.id
      ) ??
      availableChannels[0] ??
      null;

    activeChannel.value = nextChannel;
  }

  async function handleToggleChannelMute(
    channelId?: number
  ): Promise<void> {
    const targetId = channelId ?? activeChannel.value?.id;
    if (!targetId || muteRequests.has(targetId)) return;
    const channel = allChannels().find(item => item.id === targetId);
    if (!channel) return;
    const ownsPage = captureChatOwner();
    const request = new AbortController();
    const current = () => ownsPage() && muteRequests.get(targetId) === request;
    muteRequests.set(targetId, request);
    try {
      const { is_muted: muted } = await v2SetChatChannelMuteStatus(targetId, !channel.isMuted, request.signal);
      if (!current()) return;
      confirmedMutes.set(targetId, { muted, revision: ++muteRevision });
      const listedChannel = allChannels().find(item => item.id === targetId);
      if (listedChannel) listedChannel.isMuted = muted;
      if (activeChannel.value?.id === targetId) {
        activeChannel.value.isMuted = muted;
      }
      toast.success(
        muted
          ? t('chat.feedback.channelMuted')
          : t('chat.feedback.channelUnmuted')
      );
    } catch {
      if (current()) toast.error(t('chat.feedback.muteFailed'));
    } finally {
      if (muteRequests.get(targetId) === request) muteRequests.delete(targetId);
    }
  }

  function clearMuteRequests(): void {
    for (const request of muteRequests.values()) request.abort();
    muteRequests.clear();
    confirmedMutes.clear();
  }

  return {
    upsertMessage, removeChannelMessage, updateChannelPreview, refreshVisibleChannel,
    loadMessages, retryChannelHistory, handleSendMessage, handleReact, handleDeleteMessage,
    handleEditMessage, handlePinMessage, handleSearch, handleLoadMore, handleOpenMessageThread,
    handleThreadReplied, isMutePending, refreshChannels, handleToggleChannelMute,
    clearMuteRequests
  };
}
