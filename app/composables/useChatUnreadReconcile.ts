import { computed, ref, watch } from 'vue';
import { v2GetDirectReadStatus, v2SetDirectReadStatus, v2SetChatReadStatus } from '@/api/v2';
import { useDirectMessageViewport } from '@/composables/useDirectMessageViewport';
import type { V2DirectReadStatus } from '@/types/v2';
import { confirmedChatUnread, displayedChatCursor } from '@/utils/chat-channel-read';
import type { ChatState } from '@/composables/useChatState';

export type ChatUnreadReconcile = ReturnType<typeof useChatUnreadReconcile>;

export function useChatUnreadReconcile(state: ChatState) {
  const {
    preferenceStore, realtime, app, groups, groupPage, hasMoreGroups, loadingMoreGroups,
    activeGroup, loadingGroupChannels, channelLoadFailed, channelCategories, activeChannel,
    members, messages, isLoadingMessages, isSending, messagePage, hasMoreMessages, channelSearch,
    inviteDialogOpen, groupSettingsOpen, groupSettingsModel, directConversationId,
    directMessageStandaloneTarget, directSearch, directConversations, directListPage,
    hasMoreDirectConversations, directMessages, isLoadingDirectConversations,
    isLoadingDirectMessages, standaloneDirectList, directSheetOpen, isSendingDirectMessage,
    isMobileNavigationOpen, currentUserId, channelTyping, directTyping, allChannels,
    directSession
  } = state;

  let channelReadTimer: ReturnType<typeof setTimeout> | undefined;
  let pendingChannelRead = 0;
  let channelReadReceipt = 0;
  let syncingChannelRead = false;
  let directReadTimer: ReturnType<typeof setTimeout> | undefined;
  let pendingDirectRead = 0;
  let activeDirectReadWrite: number | null = null;
  let directReadRequest = 0;
  const directReadStatus = ref<V2DirectReadStatus | null>(null);
  let disposed = false;

  const lastSeenOwnDirectMessage = computed(() => {
    const through = directReadStatus.value?.participant_last_read_message_id ?? 0;
    return directMessages.value.reduce((latest, message) => message.author.user_id === currentUserId.value &&
      message.message_id <= through ? Math.max(latest, message.message_id) : latest, 0);
  });
  useDirectMessageViewport(standaloneDirectList, () => directMessages.value.map(item => item.message_id).join(','),
    () => directMessageStandaloneTarget.value !== null && directSearch.value === null, markVisibleDirectMessage);

  function captureChatOwner(): () => boolean {
    const owner = realtime.ownerRevision.value;
    const authRevision = preferenceStore.authRevision();
    return () => !disposed && realtime.ownerRevision.value === owner &&
      preferenceStore.isAuthCurrent(authRevision);
  }

  function isVisibleChannel(channelId: number): boolean {
    return activeChannel.value?.id === channelId && directConversationId.value === null &&
      directMessageStandaloneTarget.value === null && !channelSearch.value &&
      document.visibilityState === 'visible' &&
      (!isMobileNavigationOpen.value || window.matchMedia('(min-width: 768px)').matches);
  }

  async function acknowledgeDisplayedChannel(
    channelId: number, cursor: number, current: () => boolean
  ): Promise<void> {
    if (!cursor || !current() || !isVisibleChannel(channelId)) return;
    const request = ++channelReadReceipt;
    try {
      const receipt = await app.runWithContext(() => v2SetChatReadStatus(channelId, cursor));
      if (!current() || request !== channelReadReceipt || pendingChannelRead > cursor || !isVisibleChannel(channelId)) return;
      const unread = confirmedChatUnread(channelId, cursor, receipt);
      if (unread === null) return;
      const channel = allChannels().find(item => item.id === channelId);
      if (channel) channel.unreadCount = unread;
      if (activeChannel.value?.id === channelId) activeChannel.value.unreadCount = unread;
    } catch {
      // Keep the server's previous unread count and retry on the next history refresh.
    }
  }

  function scheduleChannelRead(): void {
    const channelId = activeChannel.value?.id;
    if (!channelId || !pendingChannelRead || channelReadTimer || syncingChannelRead ||
        isLoadingMessages.value || !isVisibleChannel(channelId)) return;
    const current = captureChatOwner();
    channelReadTimer = setTimeout(async () => {
      channelReadTimer = undefined;
      if (!current() || !isVisibleChannel(channelId) || isLoadingMessages.value) return;
      const cursor = displayedChatCursor(messages.value.filter(message => message.id <= pendingChannelRead));
      pendingChannelRead = 0;
      if (!cursor) return;
      syncingChannelRead = true;
      try {
        await acknowledgeDisplayedChannel(channelId, cursor, current);
      } finally {
        syncingChannelRead = false;
        scheduleChannelRead();
      }
    }, 250);
  }

  function queueChannelRead(id: number): void {
    pendingChannelRead = Math.max(pendingChannelRead, id);
    scheduleChannelRead();
  }

  function acknowledgeHistory(channelId: number, cursor: number, current: () => boolean): void {
    if (cursor && isVisibleChannel(channelId)) {
      if (pendingChannelRead <= cursor) pendingChannelRead = 0;
      void acknowledgeDisplayedChannel(channelId, cursor, current);
    }
  }

  function applyDirectReadStatus(status: V2DirectReadStatus): void {
    if (status.conversation_id === directConversationId.value) {
      const prior = directReadStatus.value;
      if ((status.last_read_message_id ?? 0) < (prior?.last_read_message_id ?? 0) ||
          (status.participant_last_read_message_id ?? 0) < (prior?.participant_last_read_message_id ?? 0)) return;
      directReadStatus.value = status;
    }
    directConversations.value = directConversations.value.map(conversation =>
      conversation.conversation_id === status.conversation_id ? { ...conversation, unread_count: status.unread_count } : conversation);
  }

  async function refreshDirectReadStatus(conversationId: number): Promise<void> {
    const owner = captureChatOwner();
    const active = conversationId === directConversationId.value;
    const request = active ? ++directReadRequest : null;
    try {
      const status = await app.runWithContext(() => v2GetDirectReadStatus(conversationId));
      if (!owner() || request !== null && (conversationId !== directConversationId.value || request !== directReadRequest)) return;
      applyDirectReadStatus(status);
    } catch { /* The current state is refreshed on the next successful read or reconnect. */ }
  }

  function directIsVisible(): boolean {
    return typeof document !== 'undefined' && document.visibilityState === 'visible' &&
      directSearch.value === null &&
      (directSheetOpen.value || directMessageStandaloneTarget.value !== null) &&
      (!isMobileNavigationOpen.value || window.matchMedia('(min-width: 768px)').matches);
  }

  function markVisibleDirectMessage(id: number): void {
    pendingDirectRead = Math.max(id, pendingDirectRead);
    scheduleDirectRead();
  }

  function scheduleDirectRead(): void {
    const conversationId = directConversationId.value;
    if (!conversationId || pendingDirectRead <= (directReadStatus.value?.last_read_message_id ?? 0) ||
        directReadTimer || activeDirectReadWrite !== null || !directIsVisible()) return;
    const owner = captureChatOwner();
    const selection = directSession.revision;
    const current = () => owner() && selection === directSession.revision && conversationId === directConversationId.value;
    directReadTimer = setTimeout(async () => {
      directReadTimer = undefined;
      if (!current() || !directIsVisible()) return;
      const cursor = pendingDirectRead;
      pendingDirectRead = 0;
      if (cursor <= (directReadStatus.value?.last_read_message_id ?? 0) ||
          !directMessages.value.some(message => message.message_id === cursor)) return;
      const request = ++directReadRequest;
      activeDirectReadWrite = request;
      try {
        const status = await app.runWithContext(() => v2SetDirectReadStatus(conversationId, cursor));
        if (current()) applyDirectReadStatus(status);
      } catch { /* A future visible cursor or reconnect can refresh the read position. */ }
      finally {
        if (activeDirectReadWrite === request) activeDirectReadWrite = null;
        if (current()) scheduleDirectRead();
      }
    }, 250);
  }

  function cancelDirectRead(): void {
    clearTimeout(directReadTimer);
    directReadTimer = undefined;
    pendingDirectRead = 0;
  }

  function watchReadCursors(closeDirectDelete: () => void): void {
    watch(directConversationId, () => {
      closeDirectDelete();
      cancelDirectRead();
      activeDirectReadWrite = null;
      directReadRequest++;
      directReadStatus.value = null;
    }, {flush:'sync'});
    watch(directConversationId, id => { if (id !== null) void refreshDirectReadStatus(id); });
    watch(isMobileNavigationOpen, scheduleDirectRead);
    watch(isMobileNavigationOpen, open => {
      if (open) { directTyping.stop(); channelTyping.stop(); }
    });
    watch([isMobileNavigationOpen, directConversationId, directMessageStandaloneTarget], scheduleChannelRead);
    watch([() => activeChannel.value?.id, realtime.ownerRevision, channelSearch], () => {
      clearTimeout(channelReadTimer);
      channelReadTimer = undefined;
      pendingChannelRead = 0;
      channelReadReceipt++;
    }, { flush: 'sync' });
  }

  function watchChatOwner(actions: {
    clearMuteRequests: () => void;
    exitDirectMessageView: () => void;
    loadChat: () => Promise<void>;
  }): void {
    const { clearMuteRequests, exitDirectMessageView, loadChat } = actions;
    watch(realtime.ownerRevision, () => {
      directTyping.reset(false);
      channelTyping.reset(false);
      clearMuteRequests();
      activeGroup.value = null;
      loadingGroupChannels.value = false;
      channelLoadFailed.value = false;
      activeChannel.value = null;
      channelCategories.value = [];
      groups.value = [];
      groupPage.value = 1;
      hasMoreGroups.value = loadingMoreGroups.value = false;
      members.value = [];
      messages.value = [];
      directConversations.value = [];
      directListPage.value = directSession.requestedPage = 1;
      hasMoreDirectConversations.value = false;
      exitDirectMessageView();
      isLoadingMessages.value = false;
      isLoadingDirectConversations.value = false;
      isLoadingDirectMessages.value = false;
      isSending.value = false;
      isSendingDirectMessage.value = false;
      messagePage.value = 1;
      hasMoreMessages.value = false;
      channelSearch.value = null;
      inviteDialogOpen.value = false;
      groupSettingsOpen.value = false;
      groupSettingsModel.value = null;
    }, {flush: 'sync'});

    watch(realtime.ownerRevision, () => {
      if (preferenceStore.isLoggedIn) void app.runWithContext(loadChat);
    }, {flush: 'post'});
  }

  function disposeOwner(): void {
    disposed = true;
  }

  function clearReadTimers(): void {
    clearTimeout(directReadTimer);
    clearTimeout(channelReadTimer);
    pendingDirectRead = 0;
  }

  return {
    lastSeenOwnDirectMessage, captureChatOwner, isVisibleChannel, scheduleChannelRead,
    queueChannelRead, acknowledgeHistory, refreshDirectReadStatus, markVisibleDirectMessage,
    scheduleDirectRead, cancelDirectRead, watchReadCursors, watchChatOwner, disposeOwner,
    clearReadTimers
  };
}
