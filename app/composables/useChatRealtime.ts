import { watch } from 'vue';
import { isDirectMessageForConversation } from '@/api/v2';
import { mapV2ChatMessage } from '@/services/chat';
import type { RealtimeMessage } from '@/composables/useRealtimeSocket';
import type { V2ChatMessage, V2DirectMessage } from '@/types/v2';
import type { ChatState } from '@/composables/useChatState';
import type { ChatUnreadReconcile } from '@/composables/useChatUnreadReconcile';
import type { ChatChannelMessages } from '@/composables/useChatChannelMessages';
import type { ChatDirectMessages } from '@/composables/useChatDirectMessages';

export type ChatRealtime = ReturnType<typeof useChatRealtime>;

export function useChatRealtime(
  state: ChatState,
  unread: ChatUnreadReconcile,
  channelActions: ChatChannelMessages,
  directActions: ChatDirectMessages
) {
  const {
    realtime, app, activeChannel, members, messages, channelSearch, directConversationId,
    directMessageStandaloneTarget, directSearch, currentUserId, channelTyping, directTyping,
    canManage, membersById, allChannels
  } = state;
  const { queueChannelRead, refreshDirectReadStatus } = unread;
  const {
    upsertMessage, removeChannelMessage, updateChannelPreview, loadMessages, refreshChannels
  } = channelActions;
  const {
    directDeleteTarget, closeDirectDelete, upsertDirectMessage, removeDirectMessage,
    refreshDirectMessage, hideDeletedDirectPreview, updateDirectConversationPreview,
    loadDirectConversations, loadDirectMessagesForConversation
  } = directActions;

  interface ChatWsEvent {
    type: string;
    data?: {
      code?: string;
      room?: string;
      channel_id?: number;
      conversation_id?: number;
      message_id?: number;
      user_id?: number;
      online_status?: 'online' | 'offline' | 'hidden';
      last_seen_at?: string | null;
      message?: V2ChatMessage;
      viewer_neutral?: boolean;
      direct_message?: V2DirectMessage;
    };
  }

  let unsubscribeRealtime: (() => void) | undefined;
  let joinedChannel: number | null = null;

  function syncChatChannel(ready: boolean, channelId: number | null): void {
    if (!ready) {
      joinedChannel = null;
      return;
    }
    if (joinedChannel === channelId) return;
    if (joinedChannel !== null) {
      realtime.send({type: 'chat_leave_channel', data: {channelId: joinedChannel}});
      joinedChannel = null;
    }
    if (channelId !== null &&
        realtime.send({type: 'chat_join_channel', data: {channelId}})) {
      joinedChannel = channelId;
    }
  }

  function updateMemberPresence(
    userId: number,
    onlineStatus: 'online' | 'offline' | 'hidden',
    lastSeenAt?: string | null
  ): void {
    members.value = members.value.map(member =>
      member.id === userId
        ? {
            ...member,
            status:
              onlineStatus === 'online' ? 'online' : 'offline',
            lastSeenAt: lastSeenAt === undefined ? member.lastSeenAt : lastSeenAt
          }
        : member
    );
    if (directMessageStandaloneTarget.value?.id === userId) {
      directMessageStandaloneTarget.value = {
        ...directMessageStandaloneTarget.value,
        status: onlineStatus === 'online' ? 'online' : 'offline',
        lastSeenAt:
          lastSeenAt === undefined ? directMessageStandaloneTarget.value.lastSeenAt : lastSeenAt
      };
    }
  }

  function handleWsMessage(event: RealtimeMessage): void {
    if (event.type === 'typing_start' || event.type === 'typing_stop') {
      channelTyping.receive(event);
      directTyping.receive(event);
      return;
    }
    if (event.type === 'direct_read_updated') {
      const conversationId = event.data?.conversation_id;
      const reader = event.data?.reader_id;
      if (typeof conversationId === 'number' && Number.isSafeInteger(conversationId) && conversationId > 0 &&
          (conversationId === directConversationId.value || reader === currentUserId.value)) {
        void refreshDirectReadStatus(conversationId);
      }
      return;
    }
    const payload: ChatWsEvent = event;
    const channelId = payload.data?.channel_id;
    if (payload.type === 'system_notification' && payload.data?.code === 'chat_channel_ready') {
      if (channelId !== undefined && joinedChannel === channelId && activeChannel.value?.id === channelId &&
          payload.data.room === `chat:channel:${channelId}`) {
        void app.runWithContext(() => loadMessages(channelId));
      }
      return;
    }
    if (
      payload.type === 'presence_update' &&
      payload.data?.user_id &&
      payload.data.online_status
    ) {
      updateMemberPresence(
        payload.data.user_id,
        payload.data.online_status,
        payload.data.last_seen_at
      );
      return;
    }

    const isActiveChannel =
      channelId !== undefined &&
      activeChannel.value?.id === channelId;

    if (
      [
        'chat_message',
        'chat_message_updated',
        'chat_reaction_updated'
      ].includes(payload.type) &&
      payload.data?.message
    ) {
      const vm = mapV2ChatMessage(
        payload.data.message,
        membersById.value
      );
      const existing = isActiveChannel ? messages.value.find(message => message.id === vm.id) : undefined;
      if (isActiveChannel && !channelSearch.value) {
        if (payload.data.viewer_neutral === true) {
          vm.canPin = canManage.value;
          vm.canDelete = canManage.value || vm.author.id === currentUserId.value;
          const reacted = new Set(existing?.reactions?.filter(reaction => reaction.reacted).map(reaction => reaction.emoji));
          for (const reaction of vm.reactions ?? []) reaction.reacted = reacted.has(reaction.emoji);
        }
        if (payload.type !== 'chat_reaction_updated') upsertMessage(vm);
        else if (existing) upsertMessage({ ...existing, reactions: vm.reactions });
      }
      if (payload.type === 'chat_message') {
        const own = vm.author.id === currentUserId.value;
        updateChannelPreview(payload.data.message, own || Boolean(existing));
        if (channelId && isActiveChannel && !own && !existing && !channelSearch.value) {
          queueChannelRead(vm.id);
        }
      }
      return;
    }

    if (payload.type === 'direct_message_updated') {
      const { conversation_id: conversationId, message_id: messageId } = payload.data ?? {};
      if (typeof conversationId === 'number' && Number.isSafeInteger(conversationId) && conversationId > 0 &&
          typeof messageId === 'number' && Number.isSafeInteger(messageId) && messageId > 0) {
        void refreshDirectMessage(conversationId, messageId);
      }
      return;
    }

    if (
      payload.type === 'direct_message_deleted' && Number.isSafeInteger(payload.data?.conversation_id) &&
      Number.isSafeInteger(payload.data?.message_id)
    ) {
      const conversationId = payload.data?.conversation_id ?? 0;
      const messageId = payload.data?.message_id ?? 0;
      if (conversationId <= 0 || messageId <= 0) return;
      if (directConversationId.value === conversationId) {
        removeDirectMessage(messageId);
        if (directDeleteTarget.value?.message_id === messageId) closeDirectDelete();
      }
      hideDeletedDirectPreview(conversationId, messageId);
      void loadDirectConversations(false);
      return;
    }

    if (payload.type === 'direct_message') {
      const directMessage = payload.data?.direct_message;
      if (!isDirectMessageForConversation(payload.data?.conversation_id, directMessage)) return;
      const isActiveConversation =
        directMessage.conversation_id === directConversationId.value;
      if (isActiveConversation && !directSearch.value) {
        upsertDirectMessage(directMessage);
      }
      updateDirectConversationPreview(
        directMessage,
        isActiveConversation && directMessage.author.user_id === currentUserId.value
      );
      return;
    }

    if (
      payload.type === 'chat_message_deleted' &&
      payload.data?.message_id
    ) {
      if (isActiveChannel) {
        removeChannelMessage(payload.data.message_id);
      }
      if (channelId !== undefined && allChannels().some(channel => channel.id === channelId)) {
        void refreshChannels().catch(() => undefined);
      }
    }
  }

  // useRealtimeSocket owns transport, heartbeat and reconnect across routes.
  watch(
    [realtime.serverReady, () => activeChannel.value?.id ?? null],
    ([ready, channelId]) => syncChatChannel(ready, channelId),
    {flush: 'sync'}
  );

  watch(realtime.recoveryRevision, () => {
    void app.runWithContext(() => {
      void loadDirectConversations(false);
      if (activeChannel.value) void loadMessages(activeChannel.value.id);
      const id = directConversationId.value;
      if (id !== null) {
        void loadDirectMessagesForConversation(id, false, false, true);
        void refreshDirectReadStatus(id);
      }
    });
  });

  function subscribeChat(): void {
    unsubscribeRealtime = realtime.subscribe(handleWsMessage);
  }

  function unsubscribeChat(): void {
    syncChatChannel(realtime.serverReady.value, null);
    unsubscribeRealtime?.();
  }

  return { subscribeChat, unsubscribeChat };
}
