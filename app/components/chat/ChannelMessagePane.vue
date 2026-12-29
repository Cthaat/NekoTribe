<script setup lang="ts">
import ChatRoom from '@/components/ChatRoom.vue';
import type { ChatMember } from '@/components/ChatMemberList.vue';
import type { CallMode } from '@/api/v2/webrtc';
import type { ChatState } from '@/composables/useChatState';
import type { ChatUnreadReconcile } from '@/composables/useChatUnreadReconcile';
import type { ChatChannelMessages } from '@/composables/useChatChannelMessages';
import type { ChatDirectMessages } from '@/composables/useChatDirectMessages';
import type { ChatGroups } from '@/composables/useChatGroups';

const { state, unread, channelActions, directActions, groupActions, startChatCall } = defineProps<{
  state: ChatState;
  unread: ChatUnreadReconcile;
  channelActions: ChatChannelMessages;
  directActions: ChatDirectMessages;
  groupActions: ChatGroups;
  startChatCall: (member: ChatMember, mode: CallMode) => Promise<void>;
}>();

const {
  activeChannel, members, messages, isLoadingMessages, failedMessageLoad, isSending,
  channelComposerRevision, channelSearch, directSearch, directMessages, hasOlderDirectMessages,
  loadingOlderDirectMessages, isLoadingDirectMessages, currentUserId, channelTyping,
  directTyping, currentUserName, canManage, chatChannels, pinnedMessages, showMobileNavigation,
  b22DiscoveryEnabled, b22GlobalSearchOpen, b22CallHistoryOpen, b23AiReadingEnabled,
  b23ChannelDigestOpen, openMemberProfile
} = state;
const { lastSeenOwnDirectMessage, markVisibleDirectMessage } = unread;
const {
  retryChannelHistory, handleSendMessage, handleReact, handleDeleteMessage, handleEditMessage,
  handlePinMessage, handleSearch, handleLoadMore, handleOpenMessageThread, isMutePending,
  handleToggleChannelMute
} = channelActions;
const {
  requestDirectDelete, handleDirectReaction, loadOlderDirectMessages, handleDirectSearch,
  handleOpenDirectMessage, handleOpenDirectMessageStandalone, onDirectSheetVisibility,
  handleSendDirectMessage
} = directActions;
const { handleKickMember } = groupActions;
</script>

<template>
  <ChatRoom
    v-if="activeChannel"
    :channel="activeChannel"
    :mute-pending="isMutePending(activeChannel.id)"
    :messages="messages"
    :members="members"
    :pinned-messages="pinnedMessages"
    :can-manage="canManage"
    :is-loading="isLoadingMessages"
    :message-load-failed="failedMessageLoad !== null"
    :is-sending="isSending"
    :current-user-id="currentUserId"
    :direct-messages="directMessages"
    :channel-search-active="channelSearch !== null"
    :direct-search-active="directSearch !== null"
    :channel-search-keyword="channelSearch?.q"
    :direct-search-keyword="directSearch?.q"
    :current-user-name="currentUserName"
    :channel-typing-count="channelTyping.typingCount.value"
    :direct-typing="directTyping.typingCount.value > 0"
    :last-seen-own-direct-message="lastSeenOwnDirectMessage"
    :is-loading-direct-messages="isLoadingDirectMessages"
    :has-older-direct-messages="hasOlderDirectMessages"
    :loading-older-direct-messages="loadingOlderDirectMessages"
    :channels="chatChannels"
    :show-mobile-navigation-toggle="true"
    :b22-discovery-enabled="b22DiscoveryEnabled"
    :b23-ai-reading-enabled="b23AiReadingEnabled"
    :composer-revision="channelComposerRevision"
    :send-message="handleSendMessage"
    @load-more="handleLoadMore"
    @retry-history="retryChannelHistory"
    @react="handleReact"
    @open-thread="handleOpenMessageThread"
    @open-global-search="b22GlobalSearchOpen = true"
    @open-call-history="b22CallHistoryOpen = true"
    @open-channel-digest="b23ChannelDigestOpen = true"
    @edit="handleEditMessage"
    @delete="handleDeleteMessage"
    @pin="handlePinMessage"
    @toggle-mute="() => handleToggleChannelMute()"
    @search="handleSearch"
    @direct-search="handleDirectSearch"
    @show-navigation="showMobileNavigation"
    @view-profile="openMemberProfile"
    @kick-member="handleKickMember"
    @open-direct-message="handleOpenDirectMessage"
    @open-direct-message-standalone="handleOpenDirectMessageStandalone"
    :send-direct-message="handleSendDirectMessage"
    @react-direct-message="handleDirectReaction"
    @typing-channel="channelTyping.edit"
    @typing-direct="directTyping.edit"
    @direct-visibility="onDirectSheetVisibility"
    @direct-message-visible="markVisibleDirectMessage"
    @start-call="startChatCall"
    @delete-direct-message="requestDirectDelete"
    @load-older-direct-messages="loadOlderDirectMessages"
  />
</template>
