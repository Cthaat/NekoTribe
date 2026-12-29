<script setup lang="ts">
import { useMessageArrivals } from '@/composables/useMessageArrivals';
import { ref, computed, watch } from 'vue';
import { Hash, Search, Phone, Video, Maximize2 } from 'lucide-vue-next';
import { Button } from '@/components/ui/button';
import { ScrollArea } from '@/components/ui/scroll-area';
import { Sheet, SheetContent } from '@/components/ui/sheet';
import UserAvatar from '@/components/UserAvatar.vue';
import ChatMessage from '@/components/ChatMessage.vue';
import ChatInput from '@/components/ChatInput.vue';
import ChatSearchFilters from '@/components/ChatSearchFilters.vue';
import { mapV2DirectMessage } from '@/services/chat';
import { useDirectMessageViewport } from '@/composables/useDirectMessageViewport';
import type { ChatMember } from '@/components/ChatMemberList.vue';
import type { V2DirectMessage } from '@/types/v2';
import type { ChatMessageFilters } from '@/api/v2/chat';
import type { CallMode } from '@/api/v2/webrtc';
import { toast } from 'vue-sonner';

const { t } = useAppLocale();

const props = defineProps<{
  currentUserId?: number;
  currentUserName?: string;
  directMessages?: V2DirectMessage[];
  directSearchActive?: boolean;
  directSearchKeyword?: string;
  directTyping?: boolean;
  lastSeenOwnDirectMessage?: number;
  isLoadingDirectMessages?: boolean;
  hasOlderDirectMessages?: boolean;
  loadingOlderDirectMessages?: boolean;
  composerRevision: number;
  sendDirectMessage: (targetUserId: number, content: string, attachments?: File[], replyToMessageId?: number) => Promise<boolean>;
  narrowSheet: boolean;
  dayKey: (date: string) => string;
  formatDateSeparator: (date: string) => string;
}>();

const emit = defineEmits<{
  (e: 'load-older-direct-messages'): void;
  (e: 'direct-search', filters: ChatMessageFilters | null): void;
  (e: 'view-profile', userId: number): void;
  (e: 'open-direct-message', member: ChatMember): void;
  (e: 'open-direct-message-standalone', member: ChatMember): void;
  (e: 'delete-direct-message', message: V2DirectMessage): void;
  (e: 'react-direct-message', messageId: number, emoji: string): void;
  (e: 'typing-direct', active: boolean): void;
  (e: 'direct-visibility', open: boolean): void;
  (e: 'direct-message-visible', messageId: number): void;
  (e: 'start-call', member: ChatMember, mode: CallMode): void;
}>();

const showDirectSearch = ref(false);
watch(() => props.directSearchActive, active => { if (active) showDirectSearch.value = true; }, { immediate: true });
const directMessageOpen = ref(false);
const directList = ref<HTMLElement | null>(null);
const directMessageTarget = ref<ChatMember | null>(null);
const directDraftRevision = ref(0);
const directReplyId = ref<number | null>(null);
const directReply = computed(() => {
  const message = props.directMessages?.find(item => item.message_id === directReplyId.value);
  return message ? mapV2DirectMessage(message) : null;
});
watch(directMessageOpen, open => emit('direct-visibility', open), { flush: 'sync' });
useDirectMessageViewport(directList, () => props.directMessages?.map(item => item.message_id).join(',') ?? '',
  () => directMessageOpen.value && !props.directSearchActive, id => emit('direct-message-visible', id));

function isDmFirstInGroup(index: number): boolean {
  const list = props.directMessages ?? [];
  if (index === 0) return true;
  const curr = list[index];
  const prev = list[index - 1];
  if (!curr || !prev) return true;
  if (curr.author.user_id !== prev.author.user_id) return true;
  const diff = new Date(curr.created_at).getTime() - new Date(prev.created_at).getTime();
  return diff > 5 * 60 * 1000 || props.dayKey(curr.created_at) !== props.dayKey(prev.created_at);
}

function isDmLastInGroup(index: number): boolean {
  const list = props.directMessages ?? [];
  const curr = list[index];
  const next = list[index + 1];
  if (!curr || !next) return true;
  if (curr.author.user_id !== next.author.user_id) return true;
  const diff = new Date(next.created_at).getTime() - new Date(curr.created_at).getTime();
  return diff > 5 * 60 * 1000 || props.dayKey(curr.created_at) !== props.dayKey(next.created_at);
}

function shouldShowDmDateSeparator(index: number): boolean {
  const list = props.directMessages ?? [];
  const msg = list[index];
  if (!msg) return false;
  if (index === 0) return true;
  const prev = list[index - 1];
  return !prev || props.dayKey(msg.created_at) !== props.dayKey(prev.created_at);
}

const openDirectMessage = (member: ChatMember) => {
  if (member.id === props.currentUserId) {
    toast.info(t('chat.feedback.cannotMessageSelf'));
    return;
  }
  directMessageTarget.value = member;
  showDirectSearch.value = false;
  directDraftRevision.value++;
  directReplyId.value = null;
  directMessageOpen.value = true;
  emit('open-direct-message', member);
};

const openDirectMessageStandalone = () => {
  if (!directMessageTarget.value) return;
  emit('open-direct-message-standalone', directMessageTarget.value);
};

const submitDirectMessage = async (content: string, attachments?: File[]): Promise<boolean> => {
  const target = directMessageTarget.value;
  if (!target) return false;
  const revision = directDraftRevision.value;
  const replyId = directReply.value?.id;
  const sent = await props.sendDirectMessage(target.id, content, attachments, replyId);
  if (sent && directMessageOpen.value && revision === directDraftRevision.value && directReplyId.value === replyId) {
    directReplyId.value = null;
  }
  return sent;
};

watch(() => props.composerRevision, () => {
  showDirectSearch.value = false;
  directDraftRevision.value++;
  directMessageOpen.value = false;
  directMessageTarget.value = null;
  directReplyId.value = null;
});

function toggleDirectSearch() {
  showDirectSearch.value = !showDirectSearch.value;
  if (!showDirectSearch.value) emit('direct-search', null);
}

const directArrivals = useMessageArrivals(() => props.directMessages?.map(m => m.message_id) ?? []);

defineExpose({ openDirectMessage });
</script>

<template>
  <Sheet v-model:open="directMessageOpen">
    <SheetContent :side="narrowSheet ? 'bottom' : 'right'" class="flex w-full flex-col p-0 sm:w-96">
      <div class="border-b border-[var(--divider)] px-5 py-4">
        <div class="flex items-start gap-3 pr-16">
          <button
            type="button"
            class="shrink-0 rounded-full focus:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
            :disabled="!directMessageTarget"
            @click="
              directMessageTarget &&
              emit('view-profile', directMessageTarget.id)
            "
          >
            <UserAvatar
              v-if="directMessageTarget"
              :src="directMessageTarget.avatar"
              :name="directMessageTarget.nickname"
              :username="directMessageTarget.username"
              :seed="directMessageTarget.id"
              size="md"
            />
          </button>
          <div class="min-w-0 flex-1">
            <div
              v-if="directMessageTarget"
              class="truncate text-base font-semibold tracking-tight"
            >
              {{ directMessageTarget.nickname }}
            </div>
            <div
              v-if="directMessageTarget"
              class="truncate text-xs text-muted-foreground"
            >
              @{{ directMessageTarget.username }}
            </div>
            <div class="mt-1 text-[11px] text-muted-foreground">
              {{ t('chat.directMessage.title') }}
            </div>
          </div>
          <Button v-if="directMessageTarget" type="button" variant="ghost" size="icon" class="h-8 w-8 shrink-0"
            :aria-label="t('chat.actions.startVoiceCall')" @click="emit('start-call',directMessageTarget,'voice')">
            <Phone class="h-4 w-4" />
          </Button>
          <Button v-if="directMessageTarget" type="button" variant="ghost" size="icon" class="h-8 w-8 shrink-0"
            :aria-label="t('chat.actions.startVideoCall')" @click="emit('start-call',directMessageTarget,'video')">
            <Video class="h-4 w-4" />
          </Button>
          <Button v-if="directMessageTarget" type="button" size="icon" variant="ghost" class="h-8 w-8 shrink-0"
            :aria-label="t('chat.actions.searchMessages')" :aria-expanded="showDirectSearch" @click="toggleDirectSearch">
            <Search class="h-4 w-4" />
          </Button>
          <Button
            variant="ghost"
            size="icon"
            class="ml-auto h-8 w-8 rounded-md text-muted-foreground hover:text-foreground"
            :disabled="!directMessageTarget"
            @click="openDirectMessageStandalone"
          >
            <Maximize2 class="h-4 w-4" />
            <span class="sr-only">{{ t('mail.actions.viewConversation') }}</span>
          </Button>
        </div>
      </div>

      <ChatSearchFilters v-if="showDirectSearch && directMessageTarget && currentUserId" :initial-keyword="directSearchKeyword" :senders="[
        { id: currentUserId, label: currentUserName || t('chat.currentUser.name') },
        { id: directMessageTarget.id, label: directMessageTarget.nickname },
      ]" @search="emit('direct-search', $event)" />

      <div v-if="directMessageTarget" class="flex min-h-0 flex-1 flex-col gap-3 p-3 sm:p-4">
        <ScrollArea class="flex-1 rounded-xl border border-border/60 bg-muted/20 p-3">
          <div class="flex min-h-full flex-col justify-end gap-3">
            <Button v-if="hasOlderDirectMessages && !isLoadingDirectMessages" variant="outline" size="sm" :disabled="loadingOlderDirectMessages" @click="emit('load-older-direct-messages')">
              {{ t('chat.directMessage.loadOlder') }}
            </Button>
            <MotionSkeletonSwap>
            <MotionMessageSkeleton v-if="isLoadingDirectMessages && !directMessages?.length" />

            <div v-else-if="!directMessages?.length" class="flex min-h-40 flex-col items-center justify-center px-4 text-center">
              <div class="mb-3 flex h-10 w-10 items-center justify-center rounded-full bg-muted/60 ring-1 ring-border/60">
                <Hash class="h-4 w-4 text-muted-foreground" />
              </div>
              <div class="text-sm font-semibold tracking-tight">
                {{ t(directSearchActive ? 'chat.messageSearch.empty' : 'chat.directMessage.emptyTitle') }}
              </div>
              <div v-if="!directSearchActive" class="mt-1 text-xs leading-relaxed text-muted-foreground">
                {{ t('chat.directMessage.emptyDescription') }}
              </div>
            </div>

            <div v-else data-message-list ref="directList" class="flex flex-col">
              <div
                v-for="(message, index) in directMessages"
                :key="message.message_id"
                :data-incoming-direct-message-id="message.author.user_id !== currentUserId ? message.message_id : undefined"
              >
                <div
                  v-if="shouldShowDmDateSeparator(index)"
                  class="my-2.5 flex justify-center"
                >
                  <span class="rounded-full bg-background/80 px-3 py-0.5 text-[11px] font-semibold text-muted-foreground">
                    {{ formatDateSeparator(message.created_at) }}
                  </span>
                </div>
                <ChatMessage
                  :message="mapV2DirectMessage(message)"
                  :animate="!directSearchActive && directArrivals.has(message.message_id)"
                  :is-own="message.author.user_id === currentUserId"
                  :allow-edit="false"
                  :hide-reply="directSearchActive"
                  :allow-delete="message.can_delete && !message.is_deleted && message.author.user_id === currentUserId"
                  show-avatar
                  :is-first-in-group="isDmFirstInGroup(index)"
                  :is-last-in-group="isDmLastInGroup(index)"
                  @reply="directReplyId = $event.id"
                  @react="(id, emoji) => emit('react-direct-message', id, emoji)"
                  @delete="emit('delete-direct-message', message)"
                  @view-profile="emit('view-profile', $event)"
                />
                <p v-if="!directSearchActive && message.message_id === lastSeenOwnDirectMessage" class="px-3 text-right text-xs text-muted-foreground">
                  {{ t('chat.directMessage.read') }}
                </p>
              </div>
            </div>
            </MotionSkeletonSwap>
          </div>
        </ScrollArea>

        <div
          v-if="!directSearchActive && directTyping"
          class="flex items-center gap-2 px-1 text-xs text-muted-foreground"
          role="status"
        >
          <span class="inline-flex items-center gap-0.5" aria-hidden="true">
            <span class="animate-typing-dot size-1.5 rounded-full bg-primary" style="animation-delay: 0ms" />
            <span class="animate-typing-dot size-1.5 rounded-full bg-primary" style="animation-delay: 150ms" />
            <span class="animate-typing-dot size-1.5 rounded-full bg-primary" style="animation-delay: 300ms" />
          </span>
          <span>
            {{ t('chat.directMessage.typing', { user: directMessageTarget.nickname }) }}
          </span>
        </div>
        <ChatInput
          v-show="!directSearchActive"
          :key="directDraftRevision"
          :placeholder="t('chat.directMessage.placeholder', { user: directMessageTarget.nickname })"
          :disabled="isLoadingDirectMessages"
          :reply-to="directReply"
          :send-message="submitDirectMessage"
          @typing="emit('typing-direct', $event)"
          @cancel-reply="directReplyId = null"
        />
      </div>
    </SheetContent>
  </Sheet>
</template>
