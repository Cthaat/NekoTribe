<script setup lang="ts">
import { onBeforeUnmount, onMounted, watch } from 'vue';
import { toast } from 'vue-sonner';
import { AlertTriangle, Inbox } from 'lucide-vue-next';
import ChatGlobalSearchDialog from '@/components/b22/ChatGlobalSearchDialog.vue';
import ChatThreadDialog from '@/components/b22/ChatThreadDialog.vue';
import { type B22ChatGlobalSearchHit } from '@/utils/b22-chat-discovery';
import AiChannelDigestDialog from '@/components/b23/AiChannelDigestDialog.vue';
import { Button } from '@/components/ui/button';
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle
} from '@/components/ui/dialog';
import { Tabs, TabsList, TabsTrigger } from '@/components/ui/tabs';
import type { ChatMember } from '@/components/ChatMemberList.vue';
import { v2CreateDirectConversation } from '@/api/v2';
import type { CallMode } from '@/api/v2/webrtc';
import B13UploadProgressCard from '@/components/b13/B13UploadProgressCard.vue';
import { useChatState } from '@/composables/useChatState';
import { useChatUnreadReconcile } from '@/composables/useChatUnreadReconcile';
import { useChatChannelMessages } from '@/composables/useChatChannelMessages';
import { useChatDirectMessages } from '@/composables/useChatDirectMessages';
import { useChatGroups } from '@/composables/useChatGroups';
import { useChatInvites } from '@/composables/useChatInvites';
import { useChatRealtime } from '@/composables/useChatRealtime';
import ChatSidebar from '@/components/chat/ChatSidebar.vue';
import ChatGroupDialogs from '@/components/chat/ChatGroupDialogs.vue';
import ChatCallOverlay from '@/components/chat/ChatCallOverlay.vue';
import DirectMessagePane from '@/components/chat/DirectMessagePane.vue';
import ChannelMessagePane from '@/components/chat/ChannelMessagePane.vue';

definePageMeta({
  layout: 'chat'
});

const state = useChatState();
const unread = useChatUnreadReconcile(state);
const channelActions = useChatChannelMessages(state, unread);
const directActions = useChatDirectMessages(state, unread);
const groupActions = useChatGroups(state, unread, channelActions, directActions);
const invites = useChatInvites(state, unread);
const chatRealtime = useChatRealtime(state, unread, channelActions, directActions);

const {
  t, localePath, route, b13Upload, realtime, calls, app, commandSearch, commandAuth,
  activeGroup, loadingGroupChannels, channelLoadFailed, activeChannel, isLoading, isSending,
  errorMessage, inviteDialogOpen, directConversationId, directMessageTargetId,
  directMessageStandaloneTarget, standaloneDirectSearchOpen, directConversations,
  isSendingDirectMessage, isMobileNavigationOpen, currentUserId, canSendActiveChannel,
  isDirectMessageStandalone, chatChannels, b22DiscoveryEnabled, b22GlobalSearchOpen,
  b22ThreadRootMessageId, b23AiReadingEnabled, b23ChannelDigestOpen, navTab, onNavTabChange,
  uploads, abortActiveChatUpload
} = state;
const {
  captureChatOwner, scheduleChannelRead, scheduleDirectRead, watchReadCursors, watchChatOwner,
  disposeOwner, clearReadTimers
} = unread;
const {
  refreshVisibleChannel, handleSearch, handleThreadReplied, clearMuteRequests
} = channelActions;
const {
  directDeleteTarget, deletingDirect, closeDirectDelete, confirmDirectDelete,
  openDirectConversation, openDirectMessageFromQuery, handleDirectSearch, exitDirectMessageView,
  abortDirectRefreshes
} = directActions;
const { loadChat, handleSelectChannel } = groupActions;
const { subscribeChat, unsubscribeChat } = chatRealtime;

async function handleSelectGlobalSearchHit(
  hit: B22ChatGlobalSearchHit
): Promise<void> {
  if (hit.kind === 'channel' && hit.channel_id !== null) {
    const targetChannel = chatChannels.value.find(
      item => item.id === hit.channel_id
    );
    if (!targetChannel) {
      toast.info(t('b22.search.jumpNotice'));
      return;
    }
    b22GlobalSearchOpen.value = false;
    navTab.value = 'groups';
    await handleSelectChannel(targetChannel);
    return;
  }
  if (hit.kind === 'direct' && hit.conversation_id !== null) {
    const conversation = directConversations.value.find(
      item => item.conversation_id === hit.conversation_id
    );
    if (!conversation) {
      toast.info(t('b22.search.jumpNotice'));
      return;
    }
    b22GlobalSearchOpen.value = false;
    navTab.value = 'direct';
    await openDirectConversation(conversation);
  }
}

async function startChatCall(member: ChatMember, mode: CallMode): Promise<void> {
  if (member.id === currentUserId.value) return;
  const current = captureChatOwner();
  try {
    const existing = member.id === directMessageTargetId.value ? directConversationId.value : null;
    const id = existing ?? (await app.runWithContext(() => v2CreateDirectConversation({target_user_id:member.id}))).conversation_id;
    if (current()) await calls.start(id,member.id,member.nickname || member.username,mode);
  } catch {
    if (current()) toast.error(t('chat.calls.problem.unavailable'));
  }
}

onMounted(() => {
  subscribeChat();
  document.addEventListener('visibilitychange', refreshVisibleChannel);
  document.addEventListener('visibilitychange', scheduleChannelRead);
  document.addEventListener('visibilitychange', scheduleDirectRead);
  void loadChat();
});

watchReadCursors(closeDirectDelete);
watchChatOwner({ clearMuteRequests, exitDirectMessageView, loadChat });

watch(
  [() => route.query.dm, () => route.query.conversation, isLoading],
  () => {
    if (!isLoading.value) {
      void app.runWithContext(openDirectMessageFromQuery);
    }
  }
);

watch([commandSearch, activeChannel, directConversationId, isLoading, realtime.ownerRevision], () => {
  const request = commandSearch.value;
  if (!request) return;
  if (request.owner !== commandAuth.revision || commandAuth.isIdentityChanging) {
    commandSearch.value = null;
    return;
  }
  if (isLoading.value || (directConversationId.value === null && !activeChannel.value)) return;
  commandSearch.value = null;
  if (directConversationId.value !== null) {
    standaloneDirectSearchOpen.value = true;
    handleDirectSearch({ q: request.query });
  } else {
    handleSearch({ q: request.query });
  }
}, { immediate: true, flush: 'post' });

onBeforeUnmount(() => {
  disposeOwner();
  commandSearch.value = null;
  uploads.channel?.abort();
  uploads.direct?.abort();
  abortDirectRefreshes();
  clearMuteRequests();
  document.removeEventListener('visibilitychange', refreshVisibleChannel);
  document.removeEventListener('visibilitychange', scheduleChannelRead);
  document.removeEventListener('visibilitychange', scheduleDirectRead);
  clearReadTimers();
  inviteDialogOpen.value = false;
  unsubscribeChat();
});
</script>

<template>
  <div class="flex h-full min-h-0 w-full min-w-0 flex-col overflow-hidden md:flex-row">
    <Dialog :open="directDeleteTarget !== null" @update:open="open => { if (!open && !deletingDirect) closeDirectDelete() }">
      <DialogContent>
        <DialogHeader>
          <DialogTitle>{{ t('chat.actions.deleteMessage') }}</DialogTitle>
          <DialogDescription>{{ t('chat.prompts.deleteDirectMessage') }}</DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button variant="outline" :disabled="deletingDirect" @click="closeDirectDelete">{{ t('common.cancel') }}</Button>
          <Button variant="destructive" :disabled="deletingDirect" @click="confirmDirectDelete">{{ t('common.delete') }}</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
    <div
      data-chat-nav-panel="true"
      class="h-full w-full min-w-0 flex-shrink-0 flex-col overflow-hidden bg-background md:w-[320px] md:border-r md:border-border"
      :class="isMobileNavigationOpen ? 'flex' : 'hidden md:flex'"
    >
      <ChatSidebar
        :state="state"
        :channel-actions="channelActions"
        :direct-actions="directActions"
        :group-actions="groupActions"
        :invites="invites"
      >
        <template #tabs>
          <Tabs
            :model-value="navTab"
            class="min-w-0 flex-1"
            @update:model-value="onNavTabChange"
          >
            <TabsList class="grid h-8 w-full grid-cols-2">
              <TabsTrigger value="direct" class="text-xs font-medium">
                {{ t('chat.directConversations.title') }}
              </TabsTrigger>
              <TabsTrigger value="groups" class="text-xs font-medium">
                {{ t('nav.main.groups') }}
              </TabsTrigger>
            </TabsList>
          </Tabs>
        </template>
      </ChatSidebar>
    </div>
    <ChatGroupDialogs
      :state="state"
      :channel-actions="channelActions"
      :group-actions="groupActions"
      :invites="invites"
    />

    <template v-if="b22DiscoveryEnabled">
      <ChatGlobalSearchDialog
        v-model:open="b22GlobalSearchOpen"
        @select-hit="handleSelectGlobalSearchHit"
      />
      <ChatCallOverlay
        :state="state"
        :direct-actions="directActions"
      />
      <ChatThreadDialog
        :open="b22ThreadRootMessageId !== null"
        :channel-id="activeChannel?.id ?? null"
        :root-message-id="b22ThreadRootMessageId"
        :can-send="canSendActiveChannel"
        @update:open="(open) => { if (!open) b22ThreadRootMessageId = null }"
        @replied="handleThreadReplied"
      />
    </template>

    <AiChannelDigestDialog
      v-if="b23AiReadingEnabled"
      v-model:open="b23ChannelDigestOpen"
      :channel-id="activeChannel?.id ?? null"
      :channel-name="activeChannel?.name"
    />

    <div
      data-chat-content-panel="true"
      class="h-full min-h-0 flex-1 min-w-0 overflow-hidden bg-background"
      :class="isMobileNavigationOpen ? 'hidden md:block' : 'block'"
    >
      <MotionMessageSkeleton v-if="isLoading && !activeChannel" />
      <div
        v-else-if="errorMessage"
        class="flex h-full items-center justify-center p-6"
      >
        <div
          class="flex max-w-md flex-col items-center gap-3 rounded-xl border border-destructive/30 bg-destructive/5 p-8 text-center"
        >
          <span
            class="flex size-12 items-center justify-center rounded-full bg-destructive/10 text-destructive"
          >
            <AlertTriangle class="h-5 w-5" />
          </span>
          <p class="text-sm text-destructive">
            {{ errorMessage }}
          </p>
          <Button
            variant="outline"
            size="sm"
            @click="loadChat"
          >
            {{ t('common.refresh') }}
          </Button>
        </div>
      </div>
      <div
        v-else-if="!activeGroup && !isDirectMessageStandalone"
        class="flex h-full items-center justify-center p-6"
      >
        <div
          class="flex max-w-md flex-col items-center gap-3 px-8 py-10 text-center"
        >
          <span
            class="flex size-12 items-center justify-center rounded-2xl border border-border/70 bg-muted/45 text-muted-foreground"
            aria-hidden="true"
          >
            <Inbox class="size-5" :stroke-width="1.75" />
          </span>
          <p class="text-sm font-medium text-foreground">
            {{
              navTab === 'direct' || directConversations.length > 0
                ? t('chat.empty.selectDirectConversation')
                : t('chat.empty.noGroups')
            }}
          </p>
          <div class="mt-1 flex flex-wrap items-center justify-center gap-2">
            <template v-if="navTab === 'direct'">
              <Button variant="outline" size="sm" @click="navTab = 'groups'">
                {{ t('nav.main.groups') }}
              </Button>
              <Button variant="ghost" size="sm" as-child>
                <NuxtLink :to="localePath('/discover')">
                  {{ t('nav.main.discover') }}
                </NuxtLink>
              </Button>
            </template>
            <Button v-else variant="outline" size="sm" as-child>
              <NuxtLink :to="localePath('/groups/discover')">
                {{ t('groups.tabs.discover') }}
              </NuxtLink>
            </Button>
          </div>
        </div>
      </div>
      <template v-else>
        <DirectMessagePane
          v-if="isDirectMessageStandalone && directMessageStandaloneTarget"
          :state="state"
          :unread="unread"
          :direct-actions="directActions"
          :start-chat-call="startChatCall"
        />
        <ChannelMessagePane
          v-else-if="activeChannel"
          :state="state"
          :unread="unread"
          :channel-actions="channelActions"
          :direct-actions="directActions"
          :group-actions="groupActions"
          :start-chat-call="startChatCall"
        />
        <div
          v-else
          class="h-full flex items-center justify-center text-muted-foreground"
        >
          {{ t(loadingGroupChannels ? 'common.loading' : channelLoadFailed
            ? 'chat.feedback.loadChannelsFailed' : 'chat.empty.noChannels') }}
        </div>
      </template>
      <div
        v-if="b13Upload.isEnabled.value && b13Upload.activeProgress.value && (isSending || isSendingDirectMessage || b13Upload.activeProgress.value.stage === 'failed')"
        class="pointer-events-none fixed bottom-20 right-4 z-40 w-[min(22rem,calc(100vw-2rem))]"
      >
        <B13UploadProgressCard
          class="pointer-events-auto"
          :progress="b13Upload.activeProgress.value"
          :can-cancel="true"
          @cancel="abortActiveChatUpload"
          @retry="b13Upload.resetProgress"
        />
      </div>
    </div>
  </div>
</template>
