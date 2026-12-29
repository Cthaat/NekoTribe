<script setup lang="ts">
import { computed } from 'vue';
import { ArrowLeft, Phone, Search, Video } from 'lucide-vue-next';
import UserAvatar from '@/components/UserAvatar.vue';
import ChatInput from '@/components/ChatInput.vue';
import ChatMessage from '@/components/ChatMessage.vue';
import ChatSearchFilters from '@/components/ChatSearchFilters.vue';
import { Button } from '@/components/ui/button';
import { ScrollArea } from '@/components/ui/scroll-area';
import type { ChatMember } from '@/components/ChatMemberList.vue';
import type { CallMode } from '@/api/v2/webrtc';
import { mapV2DirectMessage } from '@/services/chat';
import type { ChatState } from '@/composables/useChatState';
import type { ChatUnreadReconcile } from '@/composables/useChatUnreadReconcile';
import type { ChatDirectMessages } from '@/composables/useChatDirectMessages';

const { state, unread, directActions, startChatCall } = defineProps<{
  state: ChatState;
  unread: ChatUnreadReconcile;
  directActions: ChatDirectMessages;
  startChatCall: (member: ChatMember, mode: CallMode) => Promise<void>;
}>();

const {
  t, directMessageStandaloneTarget, directSearch, standaloneDirectSearchOpen,
  standaloneDirectReplyId, directMessages, hasOlderDirectMessages, loadingOlderDirectMessages,
  isLoadingDirectMessages, standaloneDirectList, currentUserId, directTyping, currentUserName,
  openMemberProfile, directSession, directArrivals
} = state;
const { lastSeenOwnDirectMessage } = unread;
const {
  canDeleteDirectMessage, requestDirectDelete, handleDirectReaction, loadOlderDirectMessages,
  handleDirectSearch, closeDirectMessageStandalone, handleSendDirectMessage
} = directActions;

async function submitStandaloneDirectMessage(content: string, attachments?: File[]): Promise<boolean> {
  const target = directMessageStandaloneTarget.value;
  if (!target) return false;
  const selection = directSession.revision;
  const replyId = standaloneDirectReply.value?.id;
  const sent = await handleSendDirectMessage(target.id, content, attachments, replyId);
  if (sent && selection === directSession.revision && standaloneDirectReplyId.value === replyId) {
    standaloneDirectReplyId.value = null;
  }
  return sent;
}

function toggleStandaloneDirectSearch(): void {
  standaloneDirectSearchOpen.value = !standaloneDirectSearchOpen.value;
  if (!standaloneDirectSearchOpen.value) handleDirectSearch(null);
}

const standaloneDirectReply = computed(() => {
  const message = directMessages.value.find(item => item.message_id === standaloneDirectReplyId.value);
  return message ? mapV2DirectMessage(message) : null;
});

function dmDayKey(value: string): string {
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return '';
  return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
}

function shouldShowDmDatePill(index: number): boolean {
  const list = directMessages.value ?? [];
  const msg = list[index];
  if (!msg) return false;
  if (index === 0) return true;
  const prev = list[index - 1];
  return !prev || dmDayKey(msg.created_at) !== dmDayKey(prev.created_at);
}

function formatDmDatePill(value: string): string {
  const d = new Date(value);
  if (Number.isNaN(d.getTime())) return '';
  const now = new Date();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const target = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const diffDays = Math.round((today - target) / 86400000);
  if (diffDays === 0) return t('chat.dateToday');
  if (diffDays === 1) return t('chat.dateYesterday');
  return d.toLocaleDateString(undefined, { month: 'short', day: 'numeric' });
}

function isDmFirstInGroup(index: number): boolean {
  const list = directMessages.value ?? [];
  if (index === 0) return true;
  const curr = list[index];
  const prev = list[index - 1];
  if (!curr || !prev) return true;
  if (curr.author.user_id !== prev.author.user_id) return true;
  const diff = new Date(curr.created_at).getTime() - new Date(prev.created_at).getTime();
  return diff > 5 * 60 * 1000 || dmDayKey(curr.created_at) !== dmDayKey(prev.created_at);
}

function isDmLastInGroup(index: number): boolean {
  const list = directMessages.value ?? [];
  const curr = list[index];
  const next = list[index + 1];
  if (!curr || !next) return true;
  if (curr.author.user_id !== next.author.user_id) return true;
  const diff = new Date(next.created_at).getTime() - new Date(curr.created_at).getTime();
  return diff > 5 * 60 * 1000 || dmDayKey(curr.created_at) !== dmDayKey(next.created_at);
}
</script>

<template>
  <div
    v-if="directMessageStandaloneTarget"
    class="flex h-full min-h-0 flex-1 flex-col overflow-hidden"
  >
    <div class="flex items-center gap-3 border-b border-border/70 bg-background/95 px-4 py-2.5">
      <Button
        variant="ghost"
        size="icon"
        class="size-8 rounded-md"
        @click="closeDirectMessageStandalone"
      >
        <ArrowLeft class="h-4 w-4" />
        <span class="sr-only">{{ t('chat.backToChannels') }}</span>
      </Button>

      <Button
        type="button"
        variant="ghost"
        size="icon"
        class="h-10 w-10 shrink-0 rounded-full p-0"
        @click="
          openMemberProfile(directMessageStandaloneTarget.id)
        "
      >
        <UserAvatar
          :src="directMessageStandaloneTarget.avatar"
          :name="directMessageStandaloneTarget.nickname"
          :username="directMessageStandaloneTarget.username"
          :seed="directMessageStandaloneTarget.id"
          size="md"
        />
      </Button>

      <div class="min-w-0 flex-1">
        <div class="truncate text-base font-semibold leading-6">
          {{ directMessageStandaloneTarget.nickname }}
        </div>
        <div class="truncate text-sm text-muted-foreground">
          @{{ directMessageStandaloneTarget.username }}
        </div>
      </div>

      <span
        class="inline-flex items-center gap-1 rounded-full border border-sky-200/60 bg-sky-100/60 px-2 py-0.5 text-[11px] font-medium text-sky-700 dark:border-sky-900/40 dark:bg-sky-950/40 dark:text-sky-300"
      >
        {{ t('chat.directMessage.title') }}
      </span>
      <Button type="button" variant="ghost" size="icon" :aria-label="t('chat.actions.searchMessages')"
        :aria-expanded="standaloneDirectSearchOpen" @click="toggleStandaloneDirectSearch">
        <Search class="h-4 w-4" />
      </Button>
      <Button type="button" variant="ghost" size="icon" :aria-label="t('chat.actions.startVoiceCall')"
        @click="startChatCall(directMessageStandaloneTarget,'voice')"><Phone class="h-4 w-4" /></Button>
      <Button type="button" variant="ghost" size="icon" :aria-label="t('chat.actions.startVideoCall')"
        @click="startChatCall(directMessageStandaloneTarget,'video')"><Video class="h-4 w-4" /></Button>
    </div>

    <ChatSearchFilters v-if="standaloneDirectSearchOpen" :initial-keyword="directSearch?.q" :senders="[
      { id: currentUserId, label: currentUserName },
      { id: directMessageStandaloneTarget.id, label: directMessageStandaloneTarget.nickname },
    ]" @search="handleDirectSearch" />

    <div class="relative min-h-0 flex-1">
      <ScrollArea class="h-full">
        <div class="min-h-full px-4 py-4">
          <Button v-if="hasOlderDirectMessages && !isLoadingDirectMessages" variant="outline" size="sm" class="mb-3" :disabled="loadingOlderDirectMessages" @click="loadOlderDirectMessages">
            {{ t('chat.directMessage.loadOlder') }}
          </Button>
          <MotionSkeletonSwap>
          <MotionMessageSkeleton v-if="isLoadingDirectMessages && !directMessages?.length" />

          <div
            v-else-if="!directMessages?.length"
            class="flex min-h-[40vh] flex-col items-center justify-center text-center text-muted-foreground"
          >
            <div class="font-medium text-foreground">
              {{ t(directSearch ? 'chat.messageSearch.empty' : 'chat.directMessage.emptyTitle') }}
            </div>
            <div v-if="!directSearch" class="mt-1 text-sm">
              {{ t('chat.directMessage.emptyDescription') }}
            </div>
          </div>

          <div v-else data-message-list ref="standaloneDirectList" class="flex flex-col pb-4">
            <div
              v-for="(message, index) in directMessages"
              :key="message.message_id"
              :data-incoming-direct-message-id="message.author.user_id !== currentUserId ? message.message_id : undefined"
            >
              <div
                v-if="shouldShowDmDatePill(index)"
                class="my-3 flex justify-center"
              >
                <span class="rounded-full bg-[var(--hover)] px-3 py-1 text-[11px] font-semibold text-muted-foreground">
                  {{ formatDmDatePill(message.created_at) }}
                </span>
              </div>
              <ChatMessage
                :message="mapV2DirectMessage(message)"
                :animate="!directSearch && directArrivals.has(message.message_id)"
                :is-own="message.author.user_id === currentUserId"
                :allow-edit="false"
                :hide-reply="directSearch !== null"
                :allow-delete="canDeleteDirectMessage(message)"
                show-avatar
                :is-first-in-group="isDmFirstInGroup(index)"
                :is-last-in-group="isDmLastInGroup(index)"
                @reply="standaloneDirectReplyId = $event.id"
                @react="handleDirectReaction"
                @delete="requestDirectDelete(message)"
                @view-profile="openMemberProfile"
              />
              <p v-if="!directSearch && message.message_id === lastSeenOwnDirectMessage" class="px-4 text-right text-xs text-muted-foreground">
                {{ t('chat.directMessage.read') }}
              </p>
            </div>
          </div>
        </MotionSkeletonSwap>
        </div>
      </ScrollArea>
    </div>

    <div
      v-if="!directSearch && directTyping.typingCount.value"
      class="flex items-center gap-2 px-4 py-1 text-xs text-muted-foreground"
      role="status"
    >
      <span class="inline-flex items-center gap-0.5" aria-hidden="true">
        <span class="animate-typing-dot size-1.5 rounded-full bg-primary" style="animation-delay: 0ms" />
        <span class="animate-typing-dot size-1.5 rounded-full bg-primary" style="animation-delay: 150ms" />
        <span class="animate-typing-dot size-1.5 rounded-full bg-primary" style="animation-delay: 300ms" />
      </span>
      <span>
        {{ t('chat.directMessage.typing', { user: directMessageStandaloneTarget.nickname }) }}
      </span>
    </div>
    <ChatInput
      v-show="!directSearch"
      :key="directSession.revision"
      :placeholder="t('chat.directMessage.placeholder', { user: directMessageStandaloneTarget.nickname })"
      :disabled="isLoadingDirectMessages"
      :reply-to="standaloneDirectReply"
      :send-message="submitStandaloneDirectMessage"
      @typing="directTyping.edit"
      @cancel-reply="standaloneDirectReplyId = null"
    />
  </div>
</template>
