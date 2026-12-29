import { ref } from 'vue';
import { toast } from 'vue-sonner';
import { notificationTargetId } from '@/utils/post-notification-target';
import type { ChatMember } from '@/components/ChatMemberList.vue';
import {
  v2CreateDirectConversation, v2CreateDirectMessage, v2DeleteDirectMessage,
  v2ListDirectConversations, v2ListDirectMessages, v2ReadDirectMessage,
  v2SetDirectMessageReaction
} from '@/api/v2';
import type { ChatMessageFilters } from '@/api/v2/chat';
import {
  mapV2DirectConversationMember, mergeDirectMessages, reconcileDirectHistory
} from '@/services/chat';
import type { V2DirectConversation, V2DirectMessage } from '@/types/v2';
import type { ChatState } from '@/composables/useChatState';
import type { ChatUnreadReconcile } from '@/composables/useChatUnreadReconcile';

export type ChatDirectMessages = ReturnType<typeof useChatDirectMessages>;

export function useChatDirectMessages(state: ChatState, unread: ChatUnreadReconcile) {
  const {
    t, route, router, preferenceStore, b13Upload, app, directConversationId,
    directMessageTargetId, directMessageStandaloneTarget, directSearch,
    standaloneDirectSearchOpen, standaloneDirectReplyId, directLinkStatus, directConversations,
    directListPage, hasMoreDirectConversations, directMessages, directHistoryPage,
    hasOlderDirectMessages, loadingOlderDirectMessages, isLoadingDirectConversations,
    isLoadingDirectMessages, directSheetOpen, isSendingDirectMessage, currentUserId,
    channelTyping, directTyping, showMobileNavigation, showMobileContent, directSession, uploads,
    uploadAttachments
  } = state;
  const { captureChatOwner, scheduleDirectRead, cancelDirectRead } = unread;

  let directLinkRequest = 0;
  let conversationRequest = 0;
  let conversationListRequest = 0;
  let liveDirectChanges: Map<number, V2DirectMessage | null> | null = null;
  const pendingDirectReactions = new Map<number, boolean>();
  const directMessageRefreshes = new Map<number, AbortController>();
  const directDeleteTarget = ref<V2DirectMessage | null>(null);
  const deletingDirect = ref(false);

  function canDeleteDirectMessage(message: V2DirectMessage): boolean {
    return message.conversation_id === directConversationId.value &&
      message.author.user_id === currentUserId.value && message.can_delete && !message.is_deleted;
  }

  function requestDirectDelete(message: V2DirectMessage): void {
    if (!deletingDirect.value && canDeleteDirectMessage(message)) directDeleteTarget.value = message;
  }

  function closeDirectDelete(): void {
    directDeleteTarget.value = null;
    deletingDirect.value = false;
  }

  async function confirmDirectDelete(): Promise<void> {
    const message = directDeleteTarget.value;
    if (!message || deletingDirect.value || !canDeleteDirectMessage(message)) return;
    const ownsPage = captureChatOwner();
    const current = () => ownsPage() && directDeleteTarget.value === message &&
      directConversationId.value === message.conversation_id;
    deletingDirect.value = true;
    try {
      await v2DeleteDirectMessage(message.conversation_id, message.message_id);
      if (!current()) return;
      removeDirectMessage(message.message_id);
      hideDeletedDirectPreview(message.conversation_id, message.message_id);
      closeDirectDelete();
      void loadDirectConversations(false);
    } catch {
      if (current()) toast.error(t('chat.feedback.deleteFailed'));
    } finally {
      if (current()) deletingDirect.value = false;
    }
  }

  function upsertDirectMessage(message: V2DirectMessage): void {
    if (liveDirectChanges?.get(message.message_id) === null) return;
    liveDirectChanges?.set(message.message_id, message);
    directMessages.value = mergeDirectMessages(directMessages.value, [message]);
  }

  function removeDirectMessage(messageId: number): void {
    liveDirectChanges?.set(messageId, null);
    directMessageRefreshes.get(messageId)?.abort();
    directMessageRefreshes.delete(messageId);
    if (standaloneDirectReplyId.value === messageId) standaloneDirectReplyId.value = null;
    directMessages.value = directMessages.value.flatMap(message => {
      if (message.message_id === messageId) return [];
      if (message.reply_to?.message_id !== messageId) return [message];
      const updated = { ...message, reply_to: undefined };
      liveDirectChanges?.set(message.message_id, updated);
      return [updated];
    });
  }

  async function refreshDirectMessage(conversationId: number, messageId: number): Promise<void> {
    const owner = captureChatOwner();
    const selection = directSession.revision;
    const current = () => owner() && selection === directSession.revision &&
      directConversationId.value === conversationId &&
      directMessages.value.some(message => message.message_id === messageId);
    if (!current()) return;
    if (pendingDirectReactions.has(messageId)) {
      pendingDirectReactions.set(messageId, true);
      return;
    }
    directMessageRefreshes.get(messageId)?.abort();
    const request = new AbortController();
    directMessageRefreshes.set(messageId, request);
    try {
      const updated = await v2ReadDirectMessage(conversationId, messageId, request.signal);
      if (current() && directMessageRefreshes.get(messageId) === request) upsertDirectMessage(updated);
    } catch {
      // A deleted or no-longer-visible message may disappear during the refresh.
    } finally {
      if (directMessageRefreshes.get(messageId) === request) directMessageRefreshes.delete(messageId);
    }
  }

  async function handleDirectReaction(messageId: number, emoji: string): Promise<void> {
    const message = directMessages.value.find(item => item.message_id === messageId);
    if (!message || pendingDirectReactions.has(messageId)) return;
    const owner = captureChatOwner();
    const selection = directSession.revision;
    const current = () => owner() && selection === directSession.revision &&
      directConversationId.value === message.conversation_id;
    if (!current()) return;
    directMessageRefreshes.get(messageId)?.abort();
    directMessageRefreshes.delete(messageId);
    pendingDirectReactions.set(messageId, false);
    try {
      const reacted = message.reactions?.some(item => item.emoji === emoji && item.reacted_by_me) ?? false;
      const updated = await v2SetDirectMessageReaction(message.conversation_id, messageId, emoji, !reacted);
      if (current() && directMessages.value.some(item => item.message_id === messageId)) upsertDirectMessage(updated);
    } catch {
      if (current()) toast.error(t('chat.feedback.reactionFailed'));
    } finally {
      if (current()) {
        const refresh = pendingDirectReactions.get(messageId);
        pendingDirectReactions.delete(messageId);
        if (refresh) void refreshDirectMessage(message.conversation_id, messageId);
      }
    }
  }

  function hideDeletedDirectPreview(conversationId: number, messageId: number): void {
    directConversations.value = directConversations.value.map(conversation =>
      conversation.conversation_id === conversationId && conversation.last_message?.message_id === messageId
        ? {...conversation, last_message: null}
        : conversation
    );
  }

  function sortDirectConversations(
    items: V2DirectConversation[]
  ): V2DirectConversation[] {
    return [...items].sort((a, b) => {
      const left = new Date(
        a.last_message?.created_at || a.updated_at
      ).getTime();
      const right = new Date(
        b.last_message?.created_at || b.updated_at
      ).getTime();
      return right - left;
    });
  }

  function upsertDirectConversation(
    conversation: V2DirectConversation
  ): void {
    const index = directConversations.value.findIndex(
      item => item.conversation_id === conversation.conversation_id
    );
    if (index === -1) {
      if (directListPage.value !== 1) return;
      const next = sortDirectConversations([
        conversation,
        ...directConversations.value
      ]);
      if (next.length > 20) hasMoreDirectConversations.value = true;
      directConversations.value = next.slice(0, 20);
      return;
    }

    const updated = [...directConversations.value];
    updated[index] = conversation;
    directConversations.value = sortDirectConversations(updated);
  }

  function updateDirectConversationPreview(
    message: V2DirectMessage,
    isActiveConversation: boolean
  ): void {
    const index = directConversations.value.findIndex(
      item => item.conversation_id === message.conversation_id
    );
    if (index === -1) {
      void loadDirectConversations(false);
      return;
    }

    const current = directConversations.value[index];
    if (!current) return;
    if (current.last_message) {
      if (message.message_id === current.last_message.message_id) return;
      const timeDifference = Date.parse(message.created_at) - Date.parse(current.last_message.created_at);
      if (timeDifference < 0 || (timeDifference === 0 && message.message_id < current.last_message.message_id)) return;
    }

    const updated = [...directConversations.value];
    const isIncoming = message.author.user_id !== currentUserId.value;
    updated[index] = {
      ...current,
      unread_count:
        isIncoming && !isActiveConversation
          ? current.unread_count + 1
          : isActiveConversation
            ? 0
            : current.unread_count,
      last_message: {
        message_id: message.message_id,
        content: message.content,
        author_name:
          message.author.display_name || message.author.username,
        created_at: message.created_at
      },
      updated_at: message.updated_at || message.created_at
    };
    directConversations.value = sortDirectConversations(updated);
    if (directListPage.value > 1) void loadDirectConversations(false);
  }

  async function loadDirectConversations(
    showLoading = true,
    page = directSession.requestedPage
  ): Promise<void> {
    const request = ++conversationListRequest;
    const ownsPage = captureChatOwner();
    const current = () => ownsPage() && request === conversationListRequest;
    directSession.requestedPage = page;
    if (showLoading) {
      isLoadingDirectConversations.value = true;
    }
    try {
      const readPage = (target: number) => app.runWithContext(() => v2ListDirectConversations({ page: target, page_size: 20 }));
      let result = await readPage(page);
      if (!current()) return;
      if (page > 1 && !result.items.length) {
        page = 1;
        result = await readPage(page);
        if (!current()) return;
      }
      if (result.meta?.page !== page) throw Error('UNEXPECTED_DIRECT_CONVERSATION_PAGE');
      directConversations.value = sortDirectConversations(
        result.items
      );
      directListPage.value = directSession.requestedPage = page;
      hasMoreDirectConversations.value = result.meta.has_next === true;
    } catch {
      if (current()) {
        directSession.requestedPage = directListPage.value;
        toast.error(t('chat.feedback.loadDirectConversationsFailed'));
      }
    } finally {
      if (current()) {
        isLoadingDirectConversations.value = false;
      }
    }
  }

  async function loadDirectMessagesForConversation(
    conversationId: number,
    clear = true,
    older = false,
    background = false
  ): Promise<void> {
    if (older && (loadingOlderDirectMessages.value || isLoadingDirectMessages.value || !hasOlderDirectMessages.value)) return;
    const request = ++conversationRequest;
    const ownsPage = captureChatOwner();
    const query = directSearch.value;
    const current = () => ownsPage() && request === conversationRequest &&
      directConversationId.value === conversationId && directSearch.value === query;
    const changes = new Map<number, V2DirectMessage | null>();
    liveDirectChanges = changes;
    const page = older ? directHistoryPage.value + 1 : 1;
    if (clear) directMessages.value = [];
    if (older) loadingOlderDirectMessages.value = true;
    else if (!background) {
      loadingOlderDirectMessages.value = false;
      isLoadingDirectMessages.value = true;
      if (clear) {
        directHistoryPage.value = 1;
        hasOlderDirectMessages.value = false;
      }
    }
    try {
      const result = await app.runWithContext(() => v2ListDirectMessages(conversationId, { page, page_size: 20, mark_read: false, ...query }));
      if (!current()) return;
      if (result.meta?.page !== page) throw Error('UNEXPECTED_DIRECT_HISTORY_PAGE');
      const pageIds = background ? new Set(result.items.map(message => message.message_id)) : null;
      const retained = pageIds ? directMessages.value.filter(message => !pageIds.has(message.message_id))
        : older ? directMessages.value : [];
      directMessages.value = reconcileDirectHistory(result.items, retained, changes);
      if (!background || directHistoryPage.value === 1) {
        directHistoryPage.value = page;
        hasOlderDirectMessages.value = result.meta.has_next === true;
      }
    } catch {
      if (current() && !background) toast.error(t('chat.feedback.loadDirectMessagesFailed'));
    } finally {
      if (liveDirectChanges === changes) liveDirectChanges = null;
      if (current()) {
        isLoadingDirectMessages.value = false;
        loadingOlderDirectMessages.value = false;
        scheduleDirectRead();
      }
    }
  }

  function loadOlderDirectMessages(): void {
    const conversationId = directConversationId.value;
    if (conversationId !== null) void loadDirectMessagesForConversation(conversationId, false, true);
  }

  async function openDirectConversation(
    conversation: V2DirectConversation
  ): Promise<void> {
    exitDirectMessageView();
    upsertDirectConversation(conversation);
    directConversationId.value = conversation.conversation_id;
    directMessageTargetId.value = conversation.participant.user_id;
    directMessageStandaloneTarget.value =
      mapV2DirectConversationMember(conversation);
    showMobileContent();
    await loadDirectMessagesForConversation(
      conversation.conversation_id
    );
  }

  function directMessageQueryUserId(): number | null {
    const raw = route.query.dm;
    const value = Array.isArray(raw) ? raw[0] : raw;
    const id = Number(value ?? 0);
    return Number.isInteger(id) && id > 0 ? id : null;
  }

  function clearDirectMessageQuery(): void {
    if (!('dm' in route.query) && !('conversation' in route.query)) return;
    const query = { ...route.query };
    delete query.dm;
    delete query.conversation;
    void router.replace({
      path: route.path,
      query
    });
  }

  function cancelDirectLinkLookup(): void {
    directLinkRequest++;
    directLinkStatus.value = null;
    clearDirectMessageQuery();
  }

  function retryDirectLinkLookup(): void {
    void app.runWithContext(openDirectMessageFromQuery);
  }

  async function openDirectMessageFromQuery(): Promise<void> {
    const current = captureChatOwner();
    const selection = directSession.revision;
    const rawConversation = route.query.conversation;
    if (rawConversation !== undefined) {
      const conversationId = notificationTargetId(rawConversation);
      if (conversationId === null) {
        cancelDirectLinkLookup();
        toast.error(t('chat.feedback.openDirectConversationFailed'));
        return;
      }
      const request = ++directLinkRequest;
      const stillCurrent = () => current() && selection === directSession.revision &&
        request === directLinkRequest && route.query.conversation === rawConversation;
      directLinkStatus.value = 'loading';
      showMobileNavigation();
      try {
        const result = await v2ListDirectConversations({ conversation_id: conversationId, page: 1, page_size: 1 });
        if (!stillCurrent()) return;
        const conversation = result.items.length === 1 ? result.items[0] : undefined;
        if (conversation?.conversation_id !== conversationId) {
          directLinkStatus.value = 'failed';
          return;
        }
        clearDirectMessageQuery();
        await openDirectConversation(conversation);
      } catch {
        if (stillCurrent()) directLinkStatus.value = 'failed';
      }
      return;
    }
    directLinkRequest++;
    directLinkStatus.value = null;
    const targetUserId = directMessageQueryUserId();
    if (!targetUserId) return;
    const originalTarget = route.query.dm;
    const sameQuery = () => current() && route.query.dm === originalTarget && route.query.conversation === undefined;
    if (targetUserId === currentUserId.value) {
      toast.error(t('chat.feedback.cannotMessageSelf'));
      clearDirectMessageQuery();
      return;
    }

    try {
      const conversation = await v2CreateDirectConversation({
        target_user_id: targetUserId
      });
      if (!sameQuery() || selection !== directSession.revision) return;
      await openDirectConversation(conversation);
      if (sameQuery()) await loadDirectConversations(false);
    } catch {
      if (sameQuery() && selection === directSession.revision) toast.error(t('chat.feedback.loadDirectMessagesFailed'));
    } finally {
      if (sameQuery()) clearDirectMessageQuery();
    }
  }

  function handleDirectSearch(filters: ChatMessageFilters | null): void {
    if (!filters && !directSearch.value) return;
    directSearch.value = filters;
    cancelDirectRead();
    if (filters) directTyping.stop();
    const id = directConversationId.value;
    if (id !== null) void loadDirectMessagesForConversation(id);
  }

  async function handleOpenDirectMessage(
    member: ChatMember,
    standalone = false
  ): Promise<void> {
    const owner = captureChatOwner();
    exitDirectMessageView();
    const selection = directSession.revision;
    const current = () => owner() && selection === directSession.revision;
    directMessageTargetId.value = member.id;
    if (standalone) {
      directMessageStandaloneTarget.value = member;
      showMobileContent();
    }
    isLoadingDirectMessages.value = true;

    try {
      const conversation = await v2CreateDirectConversation({
        target_user_id: member.id
      });
      if (!current()) return;
      directConversationId.value = conversation.conversation_id;
      upsertDirectConversation(conversation);
      await loadDirectMessagesForConversation(
        conversation.conversation_id
      );
    } catch {
      if (current()) toast.error(t('chat.feedback.loadDirectMessagesFailed'));
    } finally {
      if (current()) isLoadingDirectMessages.value = false;
    }
  }

  async function handleOpenDirectMessageStandalone(
    member: ChatMember
  ): Promise<void> {
    if (directMessageTargetId.value === member.id && directConversationId.value) {
      directMessageStandaloneTarget.value = member;
      directSheetOpen.value = false;
      handleDirectSearch(null);
      showMobileContent();
      return;
    }
    await handleOpenDirectMessage(member, true);
  }

  function onDirectSheetVisibility(open: boolean): void {
    directSheetOpen.value = open;
    if (!open && !directMessageStandaloneTarget.value) exitDirectMessageView();
    if (open) channelTyping.stop();
  }

  async function handleSelectDirectConversation(
    conversation: V2DirectConversation
  ): Promise<void> {
    if (directLinkStatus.value) cancelDirectLinkLookup();
    await openDirectConversation(conversation);
  }

  function closeDirectMessageStandalone(): void {
    exitDirectMessageView();
    showMobileNavigation();
  }

  function exitDirectMessageView(): void {
    directSession.revision++;
    directLinkRequest++;
    directLinkStatus.value = null;
    conversationRequest++;
    isSendingDirectMessage.value = false;
    uploads.direct?.abort();
    uploads.direct = null;
    pendingDirectReactions.clear();
    abortDirectRefreshes();
    directMessageRefreshes.clear();
    closeDirectDelete();
    liveDirectChanges = null;
    directMessageStandaloneTarget.value = null;
    directSearch.value = null;
    standaloneDirectSearchOpen.value = false;
    standaloneDirectReplyId.value = null;
    directConversationId.value = null;
    directMessageTargetId.value = null;
    directMessages.value = [];
    directHistoryPage.value = 1;
    hasOlderDirectMessages.value = loadingOlderDirectMessages.value = isLoadingDirectMessages.value = false;
  }

  async function handleSendDirectMessage(
    targetUserId: number,
    content: string,
    attachments: File[] = [],
    replyToMessageId?: number,
  ): Promise<boolean> {
    if (isSendingDirectMessage.value || isLoadingDirectMessages.value || directSearch.value ||
        directMessageTargetId.value !== targetUserId) return false;
    directTyping.stop();
    const owner = captureChatOwner();
    const selection = directSession.revision;
    const authRevision = preferenceStore.authRevision();
    const actorId = currentUserId.value;
    const current = () => owner() && selection === directSession.revision &&
      directMessageTargetId.value === targetUserId;
    if (!current()) return false;
    isSendingDirectMessage.value = true;
    const upload = new AbortController();
    uploads.direct = upload;

    try {
      let conversationId = directConversationId.value;
      if (!conversationId) {
        const conversation = await v2CreateDirectConversation({
          target_user_id: targetUserId
        });
        if (!current()) return false;
        conversationId = conversation.conversation_id;
        directConversationId.value = conversationId;
        upsertDirectConversation(conversation);
      }

      const mediaIds = await uploadAttachments(attachments, authRevision, upload.signal, current);
      if (!mediaIds || !current()) return false;
      const created = await v2CreateDirectMessage(conversationId, {
        content,
        media_ids: mediaIds,
        reply_to_message_id: replyToMessageId ?? null,
      }, upload.signal);
      if (!current()) return false;
      if (created.author.user_id !== actorId) throw new Error('INVALID_DIRECT_MESSAGE_AUTHOR');
      for (const file of attachments) uploads.files.delete(file);
      const isActive = directConversationId.value === conversationId;
      if (isActive && !directSearch.value) upsertDirectMessage(created);
      updateDirectConversationPreview(created, isActive);
      void loadDirectConversations(false);
      toast.success(t('chat.feedback.directMessageSent'));
      return true;
    } catch {
      if (current()) toast.error(t('chat.feedback.directMessageFailed'));
      return false;
    } finally {
      if (uploads.direct === upload) uploads.direct = null;
      if (current()) isSendingDirectMessage.value = false;
      if (b13Upload.activeProgress.value?.stage === 'completed') b13Upload.resetProgress();
    }
  }

  function abortDirectRefreshes(): void {
    for (const request of directMessageRefreshes.values()) request.abort();
  }

  return {
    directDeleteTarget, deletingDirect, canDeleteDirectMessage, requestDirectDelete,
    closeDirectDelete, confirmDirectDelete, upsertDirectMessage, removeDirectMessage,
    refreshDirectMessage, handleDirectReaction, hideDeletedDirectPreview,
    updateDirectConversationPreview, loadDirectConversations, loadDirectMessagesForConversation,
    loadOlderDirectMessages, openDirectConversation, cancelDirectLinkLookup,
    retryDirectLinkLookup, openDirectMessageFromQuery, handleDirectSearch,
    handleOpenDirectMessage, handleOpenDirectMessageStandalone, onDirectSheetVisibility,
    handleSelectDirectConversation, closeDirectMessageStandalone, exitDirectMessageView,
    handleSendDirectMessage, abortDirectRefreshes
  };
}
