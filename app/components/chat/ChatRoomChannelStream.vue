<script setup lang="ts">
import { useMessageArrivals } from '@/composables/useMessageArrivals';
import {
  type ComponentPublicInstance, ref, computed, onMounted, onBeforeUnmount, nextTick, watch
} from 'vue';
import { Hash, ArrowDown } from 'lucide-vue-next';
import { Button } from '@/components/ui/button';
import { ScrollArea } from '@/components/ui/scroll-area';
import ChatMessage from '@/components/ChatMessage.vue';
import ChatInput from '@/components/ChatInput.vue';
import ChatSearchFilters from '@/components/ChatSearchFilters.vue';
import type { ChatMessageType } from '@/components/ChatMessage.vue';
import type { ChatMember } from '@/components/ChatMemberList.vue';
import type { Channel } from '@/components/ChatChannelList.vue';
import type { ChatMessageFilters } from '@/api/v2/chat';
import { toast } from 'vue-sonner';

const { t } = useAppLocale();

const props = defineProps<{
  channel: Channel;
  messages: ChatMessageType[];
  members: ChatMember[];
  canManage?: boolean;
  isLoading?: boolean;
  messageLoadFailed?: boolean;
  isSending?: boolean;
  currentUserId?: number;
  channelSearchActive?: boolean;
  channelSearchKeyword?: string;
  channelTypingCount?: number;
  channels?: Channel[];
  b22DiscoveryEnabled?: boolean;
  composerRevision: number;
  sendMessage: (content: string, attachments?: File[], replyToMessageId?: number) => Promise<boolean>;
  showSearch: boolean;
  dayKey: (date: string) => string;
  formatDateSeparator: (date: string) => string;
}>();

const emit = defineEmits<{
  (e: 'load-more'): void;
  (e: 'retry-history'): void;
  (e: 'react', messageId: number, emoji: string): void;
  (e: 'open-thread', message: ChatMessageType): void;
  (e: 'edit', message: ChatMessageType): void;
  (e: 'delete', messageId: number): void;
  (e: 'pin', messageId: number): void;
  (e: 'search', filters: ChatMessageFilters | null): void;
  (e: 'view-profile', userId: number): void;
  (e: 'typing-channel', active: boolean): void;
}>();

const channelSearchSenders = computed(() => {
  const senders = new Map(props.members.map(member => [member.id, member.nickname || member.username]));
  for (const {author} of props.messages) {
    if (!senders.has(author.id)) senders.set(author.id, author.nickname || author.username);
  }
  return Array.from(senders, ([id, label]) => ({id,label}));
});
const replyTo = ref<ChatMessageType | null>(null);
const messagesScrollAreaRef =
  ref<ComponentPublicInstance | null>(null);
const messagesContainerRef = ref<HTMLElement | null>(null);
const isAtBottom = ref(true);
const hasNewMessages = ref(false);

const canSendInChannel = computed(() => {
  if (props.channel.type === 'text') return true;
  if (props.channel.type === 'announcement') {
    return props.canManage === true;
  }
  return false;
});

const composerDisabledReason = computed(() => {
  if (
    props.channel.type === 'announcement' &&
    props.canManage !== true
  ) {
    return t('chat.input.announcementReadOnly');
  }
  if (!canSendInChannel.value) {
    return t('chat.input.unsupportedChannel');
  }
  return '';
});

const isComposerDisabled = computed(
  () =>
    props.isSending === true || !canSendInChannel.value
);

// 判断消息是否是同一组的第一条（同一用户连续发送）
const isFirstInGroup = (index: number) => {
  if (index === 0) return true;
  const currentMsg = props.messages[index];
  const prevMsg = props.messages[index - 1];
  if (!currentMsg || !prevMsg) return true;

  // 系统消息始终独立
  if (currentMsg.type === 'system') return true;
  if (prevMsg.type === 'system') return true;

  // 不同作者
  if (currentMsg.author.id !== prevMsg.author.id)
    return true;

  // 时间间隔超过5分钟
  const currentTime = new Date(
    currentMsg.createdAt
  ).getTime();
  const prevTime = new Date(prevMsg.createdAt).getTime();
  if (currentTime - prevTime > 5 * 60 * 1000) return true;
  if (props.dayKey(currentMsg.createdAt) !== props.dayKey(prevMsg.createdAt)) return true;

  return false;
};

const isLastInGroup = (index: number) => {
  const currentMsg = props.messages[index];
  const nextMsg = props.messages[index + 1];
  if (!currentMsg || !nextMsg) return true;
  if (currentMsg.type === 'system' || nextMsg.type === 'system') return true;
  if (currentMsg.author.id !== nextMsg.author.id) return true;
  const currentTime = new Date(currentMsg.createdAt).getTime();
  const nextTime = new Date(nextMsg.createdAt).getTime();
  if (nextTime - currentTime > 5 * 60 * 1000) return true;
  return props.dayKey(currentMsg.createdAt) !== props.dayKey(nextMsg.createdAt);
};

function shouldShowDateSeparator(index: number): boolean {
  const msg = props.messages[index];
  if (!msg) return false;
  if (index === 0) return true;
  const prev = props.messages[index - 1];
  return !prev || props.dayKey(msg.createdAt) !== props.dayKey(prev.createdAt);
}

// 是否显示头像
const shouldShowAvatar = (index: number) => {
  return isLastInGroup(index);
};

// 是否是自己的消息
const isOwnMessage = (message: ChatMessageType) => {
  return (
    props.currentUserId !== undefined &&
    message.author.id === props.currentUserId
  );
};

function getMessagesViewport(): HTMLElement | null {
  const root = messagesScrollAreaRef.value?.$el;
  if (!(root instanceof HTMLElement)) return null;
  return root.querySelector<HTMLElement>(
    '[data-slot="scroll-area-viewport"]'
  );
}

// 滚动到底部
const scrollToBottom = async (smooth = true) => {
  await nextTick();
  if (messagesContainerRef.value) {
    messagesContainerRef.value.scrollTo({
      top: messagesContainerRef.value.scrollHeight,
      behavior: smooth ? 'smooth' : 'auto'
    });
  }
};

// 处理滚动
const handleScroll = () => {
  if (messagesContainerRef.value) {
    const { scrollTop, scrollHeight, clientHeight } =
      messagesContainerRef.value;
    isAtBottom.value =
      scrollHeight - scrollTop - clientHeight < 100;

    if (isAtBottom.value) {
      hasNewMessages.value = false;
    }

    // 加载更多
    if (scrollTop < 100) {
      emit('load-more');
    }
  }
};

// 处理发送
const handleSend = async (
  content: string,
  attachments?: File[]
): Promise<boolean> => {
  if (isComposerDisabled.value) return false;
  const revision = props.composerRevision;
  const replyId = replyTo.value?.id;
  const sent = await props.sendMessage(content, attachments, replyId);
  if (!sent || revision !== props.composerRevision) return false;
  if (replyTo.value?.id === replyId) replyTo.value = null;
  scrollToBottom();
  return true;
};

watch(() => props.composerRevision, () => {
  replyTo.value = null;
});

// 处理回复
const handleReply = (message: ChatMessageType) => {
  replyTo.value = message;
};

// 取消回复
const cancelReply = () => {
  replyTo.value = null;
};

// 复制消息
const handleCopy = (content: string) => {
  navigator.clipboard.writeText(content);
  toast.success(t('chat.feedback.copied'));
};

// 监听新消息
watch(
  () => props.messages.length,
  (newLen, oldLen) => {
    if (newLen > oldLen) {
      if (isAtBottom.value) {
        scrollToBottom();
      } else {
        hasNewMessages.value = true;
      }
    }
  }
);

// 初始滚动到底部
onMounted(async () => {
  await nextTick();
  messagesContainerRef.value = getMessagesViewport();
  messagesContainerRef.value?.addEventListener(
    'scroll',
    handleScroll,
    { passive: true }
  );
  scrollToBottom(false);
});

onBeforeUnmount(() => {
  messagesContainerRef.value?.removeEventListener(
    'scroll',
    handleScroll
  );
});
const channelArrivals = useMessageArrivals(() => props.messages.map(m => m.id));
</script>

<template>
  <!-- 搜索栏 -->
  <ChatSearchFilters v-if="showSearch" :senders="channelSearchSenders" :initial-keyword="channelSearchKeyword" @search="emit('search', $event)" />

  <!-- 消息区域 -->
  <div class="relative min-h-0 flex-1">
    <ScrollArea
      ref="messagesScrollAreaRef"
      class="h-full"
    >
      <MotionSkeletonSwap class="min-h-full">
        <!-- 加载中 -->
        <MotionMessageSkeleton v-if="isLoading && !messages.length" />
        <div v-else-if="messageLoadFailed" class="flex items-center justify-center gap-3 px-3 py-3">
          <p class="text-sm text-destructive" role="alert">{{ t('chat.feedback.loadMessagesFailed') }}</p>
          <Button size="sm" variant="outline" @click="emit('retry-history')">{{ t('common.retry') }}</Button>
        </div>

        <!-- 消息列表 -->
        <div v-else-if="messages.length" data-message-list class="py-3">
          <template
            v-for="(message, index) in messages"
            :key="message.id"
          >
            <div
              v-if="shouldShowDateSeparator(index)"
              class="my-3 flex justify-center"
            >
              <span class="rounded-full bg-[var(--hover)] px-3 py-1 text-[11px] font-semibold text-muted-foreground">
                {{ formatDateSeparator(message.createdAt) }}
              </span>
            </div>
            <ChatMessage
              :message="message"
              :animate="!channelSearchActive && channelArrivals.has(message.id)"
              :is-own="isOwnMessage(message)"
              :allow-edit="!channelSearchActive"
              :hide-reply="channelSearchActive"
              :show-thread-action="Boolean(props.b22DiscoveryEnabled) && !channelSearchActive"
              :show-avatar="shouldShowAvatar(index)"
              :is-first-in-group="isFirstInGroup(index)"
              :is-last-in-group="isLastInGroup(index)"
              @reply="handleReply"
              @open-thread="emit('open-thread', $event)"
              @edit="emit('edit', $event)"
              @delete="emit('delete', $event)"
              @pin="emit('pin', $event)"
              @react="
                (id: number, emoji: string) =>
                  emit('react', id, emoji)
              "
              @copy="handleCopy"
              @view-profile="emit('view-profile', $event)"
            />
          </template>
        </div>

        <!-- 空状态 -->
        <div
          v-else
          class="flex min-h-[calc(100vh-14rem)] flex-col items-center justify-center px-6 text-center"
        >
          <div class="mb-4 flex h-14 w-14 items-center justify-center rounded-full bg-muted/60 ring-1 ring-border/60">
            <Hash class="h-6 w-6 text-muted-foreground" />
          </div>
          <h3 class="text-base font-semibold tracking-tight">
            {{
              channelSearchActive ? t('chat.messageSearch.empty') : t('chat.message.emptyTitle', {
                channel: channel.name
              })
            }}
          </h3>
          <p v-if="!channelSearchActive" class="mt-1.5 max-w-sm text-sm leading-relaxed text-muted-foreground">
            {{ t('chat.message.emptyDescription') }}
          </p>
        </div>
      </MotionSkeletonSwap>
    </ScrollArea>

    <!-- 新消息提示 -->
    <div
      v-if="hasNewMessages && !isAtBottom"
      class="absolute bottom-4 left-1/2 -translate-x-1/2"
    >
      <Button
        size="sm"
        class="h-8 gap-1.5 rounded-full px-3 shadow-md"
        @click="scrollToBottom"
      >
        <ArrowDown class="h-3.5 w-3.5" />
        {{ t('chat.message.newMessages') }}
      </Button>
    </div>
  </div>

  <!-- 输入区域 -->
  <div
    v-if="!channelSearchActive && channelTypingCount"
    class="flex items-center gap-2 px-4 py-1 text-xs text-muted-foreground"
    role="status"
  >
    <span class="inline-flex items-center gap-0.5" aria-hidden="true">
      <span class="animate-typing-dot size-1.5 rounded-full bg-primary" style="animation-delay: 0ms" />
      <span class="animate-typing-dot size-1.5 rounded-full bg-primary" style="animation-delay: 150ms" />
      <span class="animate-typing-dot size-1.5 rounded-full bg-primary" style="animation-delay: 300ms" />
    </span>
    <span>
      {{ channelTypingCount === 1 ? t('chat.channelTyping.one') : t('chat.channelTyping.many', {count:channelTypingCount}) }}
    </span>
  </div>
  <ChatInput
    v-show="!channelSearchActive"
    :key="composerRevision"
    :channel-name="channel.name"
    :reply-to="replyTo"
    :disabled="isComposerDisabled"
    :disabled-reason="composerDisabledReason"
    :members="members"
    :channels="channels"
    :send-message="handleSend"
    @cancel-reply="cancelReply"
    @typing="emit('typing-channel', $event)"
  />
</template>
