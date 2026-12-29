<script setup lang="ts">
import { History, Search } from 'lucide-vue-next';
import ChatChannelList from '@/components/ChatChannelList.vue';
import ChatDirectConversationList from '@/components/ChatDirectConversationList.vue';
import { Button } from '@/components/ui/button';
import type { ChatState } from '@/composables/useChatState';
import type { ChatChannelMessages } from '@/composables/useChatChannelMessages';
import type { ChatDirectMessages } from '@/composables/useChatDirectMessages';
import type { ChatGroups } from '@/composables/useChatGroups';
import type { ChatInvites } from '@/composables/useChatInvites';

const { state, channelActions, directActions, groupActions, invites } = defineProps<{
  state: ChatState;
  channelActions: ChatChannelMessages;
  directActions: ChatDirectMessages;
  groupActions: ChatGroups;
  invites: ChatInvites;
}>();

const {
  t, commandSearch, groups, hasMoreGroups, loadingMoreGroups, activeGroup, loadingGroupChannels,
  channelLoadFailed, channelCategories, activeChannel, isLoading, directConversationId,
  directLinkStatus, directConversations, directListPage, hasMoreDirectConversations,
  isLoadingDirectConversations, currentUserName, canManage,
  b22DiscoveryEnabled, b22GlobalSearchOpen, b22CallHistoryOpen, navTab, navTabTransition,
  openMemberProfile
} = state;
const { isMutePending, handleToggleChannelMute } = channelActions;
const {
  loadDirectConversations, cancelDirectLinkLookup, retryDirectLinkLookup,
  handleSelectDirectConversation
} = directActions;
const {
  openNotificationSettings, openGroupSettings, retryGroupChannels, loadMoreGroups,
  handleSelectChannel, handleSelectGroup, handleCreateChannel, handleEditChannel,
  handleDeleteChannel
} = groupActions;
const { openInviteDialog } = invites;
</script>

<template>
  <div class="flex h-full min-h-0 flex-col">
    <div class="flex h-13 shrink-0 items-center gap-1.5 border-b border-border/70 px-3">
      <slot name="tabs" />
      <template v-if="b22DiscoveryEnabled">
        <Button
          type="button"
          variant="outline"
          size="icon"
          class="size-8 shrink-0"
          :aria-label="t('b22.search.openAction')"
          @click="b22GlobalSearchOpen = true"
        >
          <Search class="h-4 w-4" />
        </Button>
        <Button
          type="button"
          variant="outline"
          size="icon"
          class="size-8 shrink-0"
          :aria-label="t('b22.callHistory.openAction')"
          @click="b22CallHistoryOpen = true"
        >
          <History class="h-4 w-4" />
        </Button>
      </template>
    </div>
    <p v-if="directLinkStatus === 'loading'" class="px-3 py-2 text-xs text-muted-foreground" role="status">
      {{ t('common.loading') }}
    </p>
    <div v-else-if="directLinkStatus === 'failed'" class="space-y-2 px-3 py-2">
      <p class="text-xs text-destructive" role="alert">{{ t('chat.feedback.openDirectConversationFailed') }}</p>
      <div class="flex gap-2">
        <Button size="sm" variant="outline" @click="retryDirectLinkLookup">{{ t('common.retry') }}</Button>
        <Button size="sm" variant="ghost" @click="cancelDirectLinkLookup">{{ t('common.cancel') }}</Button>
      </div>
    </div>
    <div v-if="commandSearch" class="flex items-center justify-between gap-2 px-3 py-2 text-xs text-muted-foreground">
      <p role="status">{{ t('commandPalette.selectConversation') }}</p>
      <Button size="sm" variant="ghost" @click="commandSearch = null">{{ t('common.cancel') }}</Button>
    </div>
    <Transition :name="navTabTransition" mode="out-in">
      <div v-if="navTab === 'direct'" key="direct" class="min-h-0 flex-1">
        <ChatDirectConversationList
          class="h-full"
          :conversations="directConversations"
          :active-conversation-id="directConversationId"
          :is-loading="isLoadingDirectConversations"
          :page="directListPage"
          :has-next="hasMoreDirectConversations"
          @change-page="(page: number) => loadDirectConversations(true, page)"
          @select="handleSelectDirectConversation"
          @view-profile="openMemberProfile"
        />
      </div>
      <div v-else key="groups" class="flex min-h-0 flex-1 flex-col">
        <p v-if="loadingGroupChannels" class="px-3 py-2 text-xs text-muted-foreground" role="status">
          {{ t('common.loading') }}
        </p>
        <div v-else-if="channelLoadFailed" class="flex items-center justify-between gap-2 px-3 py-2">
          <p class="text-xs text-destructive" role="alert">{{ t('chat.feedback.loadChannelsFailed') }}</p>
          <Button size="sm" variant="outline" @click="retryGroupChannels">{{ t('common.retry') }}</Button>
        </div>
        <ChatChannelList
          class="flex-1"
          :categories="channelCategories"
          :active-channel-id="activeChannel?.id"
          :group-name="activeGroup?.name"
          :group-avatar="activeGroup?.avatar"
          :groups="groups"
          :has-more-groups="hasMoreGroups"
          :loading-more-groups="isLoading || loadingMoreGroups"
          :active-group-id="activeGroup?.id"
          :can-manage="canManage"
          :current-user-name="currentUserName"
          @select-group="handleSelectGroup"
          @load-more-groups="loadMoreGroups"
          @select="handleSelectChannel"
          @create-channel="handleCreateChannel"
          @edit-channel="handleEditChannel"
          @delete-channel="handleDeleteChannel"
          @toggle-mute="handleToggleChannelMute"
          :is-mute-pending="isMutePending"
          @invite-members="openInviteDialog"
          @notification-settings="openNotificationSettings"
          @settings="openGroupSettings"
        />
      </div>
    </Transition>
  </div>
</template>
