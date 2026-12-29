<script setup lang="ts">
import { ref, computed, watch } from 'vue';
import {
  Hash, Pin, Bell, BellOff, Search, Phone, Video, PanelLeftOpen, PanelRightClose,
  PanelRightOpen, History, Sparkles
} from 'lucide-vue-next';
import { Button } from '@/components/ui/button';
import AppEmptyState from '@/components/app/AppEmptyState.vue';
import { Switch } from '@/components/ui/switch';
import { Label } from '@/components/ui/label';
import { Tooltip, TooltipContent, TooltipProvider, TooltipTrigger } from '@/components/ui/tooltip';
import { Sheet, SheetContent, SheetHeader, SheetTitle, SheetTrigger } from '@/components/ui/sheet';
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle
} from '@/components/ui/dialog';
import ChatMemberList from './ChatMemberList.vue';
import type { ChatMessageType } from './ChatMessage.vue';
import type { ChatMember } from './ChatMemberList.vue';
import type { Channel } from './ChatChannelList.vue';
import type { V2DirectMessage } from '@/types/v2';
import type { ChatMessageFilters } from '@/api/v2/chat';
import type { CallMode } from '@/api/v2/webrtc';
import { useMediaQuery } from '@vueuse/core';
import ChatRoomChannelStream from '@/components/chat/ChatRoomChannelStream.vue';
import ChatRoomDirectSheet from '@/components/chat/ChatRoomDirectSheet.vue';

const narrowSheet = useMediaQuery('(max-width: 639px)');
const { t, locale } = useAppLocale();

const props = defineProps<{
  channel: Channel;
  messages: ChatMessageType[];
  members: ChatMember[];
  pinnedMessages?: ChatMessageType[];
  canManage?: boolean;
  mutePending?: boolean;
  isLoading?: boolean;
  messageLoadFailed?: boolean;
  isSending?: boolean;
  currentUserId?: number;
  currentUserName?: string;
  directMessages?: V2DirectMessage[];
  channelSearchActive?: boolean;
  directSearchActive?: boolean;
  channelSearchKeyword?: string;
  directSearchKeyword?: string;
  channelTypingCount?: number;
  directTyping?: boolean;
  lastSeenOwnDirectMessage?: number;
  isLoadingDirectMessages?: boolean;
  hasOlderDirectMessages?: boolean;
  loadingOlderDirectMessages?: boolean;
  channels?: Channel[];
  showMobileNavigationToggle?: boolean;
  b22DiscoveryEnabled?: boolean;
  b23AiReadingEnabled?: boolean;
  composerRevision: number;
  sendMessage: (content: string, attachments?: File[], replyToMessageId?: number) => Promise<boolean>;
  sendDirectMessage: (targetUserId: number, content: string, attachments?: File[], replyToMessageId?: number) => Promise<boolean>;
}>();

const emit = defineEmits<{
  (e: 'load-more'): void;
  (e: 'retry-history'): void;
  (e: 'load-older-direct-messages'): void;
  (e: 'react', messageId: number, emoji: string): void;
  (e: 'reply', message: ChatMessageType): void;
  (e: 'open-thread', message: ChatMessageType): void;
  (e: 'open-global-search'): void;
  (e: 'open-call-history'): void;
  (e: 'open-channel-digest'): void;
  (e: 'edit', message: ChatMessageType): void;
  (e: 'delete', messageId: number): void;
  (e: 'pin', messageId: number): void;
  (e: 'toggle-mute'): void;
  (e: 'search', filters: ChatMessageFilters | null): void;
  (e: 'direct-search', filters: ChatMessageFilters | null): void;
  (e: 'show-navigation'): void;
  (e: 'view-profile', userId: number): void;
  (e: 'kick-member', userId: number): void;
  (e: 'open-direct-message', member: ChatMember): void;
  (e: 'open-direct-message-standalone', member: ChatMember): void;
  (e: 'delete-direct-message', message: V2DirectMessage): void;
  (e: 'react-direct-message', messageId: number, emoji: string): void;
  (e: 'typing-channel', active: boolean): void;
  (e: 'typing-direct', active: boolean): void;
  (e: 'direct-visibility', open: boolean): void;
  (e: 'direct-message-visible', messageId: number): void;
  (e: 'start-call', member: ChatMember, mode: CallMode): void;
}>();

// 状态
const showMemberList = ref(true);
const mobileMemberListOpen = ref(false);
const showPinnedMessages = ref(false);
const showSearch = ref(false);
watch(() => props.channelSearchActive, active => { if (active) showSearch.value = true; }, { immediate: true });
const notificationSettingsOpen = ref(false);
const callDialogOpen = ref(false);
const callDialogType = ref<CallMode>('voice');
const callMemberId = ref<number | ''>('');
const callMembers = computed(() => props.members.filter(member => member.id !== props.currentUserId));

const directSheet = ref<InstanceType<typeof ChatRoomDirectSheet> | null>(null);

function dayKey(dateStr: string): string {
  const d = new Date(dateStr);
  if (Number.isNaN(d.getTime())) return '';
  return `${d.getFullYear()}-${d.getMonth()}-${d.getDate()}`;
}

function formatDateSeparator(dateStr: string): string {
  const d = new Date(dateStr);
  if (Number.isNaN(d.getTime())) return '';
  const now = new Date();
  const today = new Date(now.getFullYear(), now.getMonth(), now.getDate()).getTime();
  const target = new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime();
  const diffDays = Math.round((today - target) / 86400000);
  if (diffDays === 0) return t('chat.dateToday');
  if (diffDays === 1) return t('chat.dateYesterday');
  return d.toLocaleDateString(locale.value === 'en' ? 'en-US' : 'zh-CN', {
    month: 'short',
    day: 'numeric'
  });
}

const openCallDialog = (type: CallMode) => {
  callDialogType.value = type;
  callMemberId.value = '';
  callDialogOpen.value = true;
};

const handleStartCall = () => {
  const member = callMembers.value.find(item => item.id === callMemberId.value);
  if (!member) return;
  callDialogOpen.value = false;
  emit('start-call',member,callDialogType.value);
};

watch(() => props.composerRevision, () => { showSearch.value = false; });

function toggleSearch() {
  showSearch.value = !showSearch.value;
  if (!showSearch.value) emit('search', null);
}
</script>

<template>
  <div class="flex h-full min-h-0 overflow-hidden">
    <!-- 主聊天区域 -->
    <div class="flex min-h-0 flex-1 flex-col overflow-hidden min-w-0">
      <!-- 频道头部 -->
      <div
        class="flex h-13 shrink-0 items-center justify-between gap-2 border-b border-border/70 bg-background/95 px-3 sm:px-4"
      >
        <div class="flex min-w-0 items-center gap-2">
          <Button
            v-if="showMobileNavigationToggle"
            variant="ghost"
            size="icon"
            class="h-8 w-8 shrink-0 rounded-md text-muted-foreground hover:text-foreground md:hidden"
            @click="emit('show-navigation')"
          >
            <PanelLeftOpen class="h-4 w-4" />
            <span class="sr-only">
              {{ t('chat.backToChannels') }}
            </span>
          </Button>
          <Hash class="h-4 w-4 shrink-0 text-muted-foreground" />
          <span class="truncate text-sm font-semibold">
            {{ channel.name }}
          </span>
          <span class="mx-1 hidden h-4 w-px bg-border sm:block" aria-hidden="true" />
          <span
            class="hidden max-w-xs truncate text-xs text-muted-foreground sm:inline"
          >
            {{
              channel.lastMessage ||
              t('chat.channelDescriptionFallback')
            }}
          </span>
        </div>

        <div class="flex items-center gap-0.5">
          <TooltipProvider>
            <!-- 语音通话 -->
            <Tooltip>
              <TooltipTrigger as-child>
                <Button
                  variant="ghost"
                  size="icon"
                    class="size-8 text-muted-foreground hover:text-foreground"
                    :aria-label="t('chat.actions.startVoiceCall')"
                  @click="openCallDialog('voice')"
                >
                  <Phone class="h-4 w-4" />
                </Button>
              </TooltipTrigger>
              <TooltipContent>
                <p>{{ t('chat.actions.startVoiceCall') }}</p>
              </TooltipContent>
            </Tooltip>

            <!-- 视频通话 -->
            <Tooltip>
              <TooltipTrigger as-child>
                <Button
                  variant="ghost"
                  size="icon"
                    class="size-8 text-muted-foreground hover:text-foreground"
                    :aria-label="t('chat.actions.startVideoCall')"
                  @click="openCallDialog('video')"
                >
                  <Video class="h-4 w-4" />
                </Button>
              </TooltipTrigger>
              <TooltipContent>
                <p>{{ t('chat.actions.startVideoCall') }}</p>
              </TooltipContent>
            </Tooltip>

            <!-- 置顶消息 -->
            <Sheet v-model:open="showPinnedMessages">
              <Tooltip>
                <TooltipTrigger as-child>
                  <SheetTrigger as-child>
                    <Button
                      variant="ghost"
                      size="icon"
                      class="relative h-8 w-8 rounded-md text-muted-foreground hover:text-foreground"
                    >
                      <Pin class="h-4 w-4" />
                      <span
                        v-if="pinnedMessages?.length"
                        class="absolute -right-0.5 -top-0.5 inline-flex h-4 min-w-[16px] items-center justify-center rounded-full bg-primary px-1 text-[10px] font-medium tabular-nums text-primary-foreground"
                      >
                        {{ pinnedMessages.length }}
                      </span>
                    </Button>
                  </SheetTrigger>
                </TooltipTrigger>
                <TooltipContent>
                  <p>{{ t('chat.message.pinnedMessages') }}</p>
                </TooltipContent>
              </Tooltip>
              <SheetContent :side="narrowSheet ? 'bottom' : 'right'" class="w-full sm:w-80">
                <SheetHeader>
                  <SheetTitle class="text-base font-semibold tracking-tight">
                    {{ t('chat.message.pinnedMessages') }}
                  </SheetTitle>
                </SheetHeader>
                <div class="mt-4 space-y-2 px-2">
                  <AppEmptyState
                    v-if="!pinnedMessages?.length"
                    compact
                    :icon="Pin"
                    :title="t('chat.message.noPinnedMessages')"
                  />
                  <div
                    v-for="msg in pinnedMessages"
                    :key="msg.id"
                    class="rounded-lg border border-border/70 bg-muted/30 p-3 transition-colors hover:bg-muted/50"
                  >
                    <div class="mb-1 flex items-center gap-2">
                      <span class="truncate text-sm font-medium">
                        {{ msg.author.nickname }}
                      </span>
                      <span class="text-[11px] tabular-nums text-muted-foreground">
                        {{ new Date(msg.createdAt).toLocaleDateString() }}
                      </span>
                    </div>
                    <p class="text-sm leading-relaxed text-foreground">
                      {{ msg.content }}
                    </p>
                  </div>
                </div>
              </SheetContent>
            </Sheet>

            <!-- 通知设置 -->
            <Sheet v-model:open="notificationSettingsOpen">
              <Tooltip>
                <TooltipTrigger as-child>
                  <SheetTrigger as-child>
                    <Button
                      variant="ghost"
                      size="icon"
                        class="size-8 text-muted-foreground hover:text-foreground"
                        :aria-label="t('chat.actions.notificationSettings')"
                    >
                      <component
                        :is="channel.isMuted ? BellOff : Bell"
                        class="h-4 w-4"
                      />
                    </Button>
                  </SheetTrigger>
                </TooltipTrigger>
                <TooltipContent>
                  <p>{{ t('chat.actions.notificationSettings') }}</p>
                </TooltipContent>
              </Tooltip>
              <SheetContent :side="narrowSheet ? 'bottom' : 'right'" class="w-full p-6 sm:w-80">
                <SheetHeader>
                  <SheetTitle class="text-base font-semibold tracking-tight">
                    {{ t('chat.notifications.title') }}
                  </SheetTitle>
                </SheetHeader>
                <div class="mt-6">
                  <div
                    class="flex items-center justify-between gap-4 rounded-lg border border-border/60 bg-card p-3"
                  >
                    <div class="space-y-0.5">
                      <Label class="text-sm font-medium">
                        {{ t('chat.notifications.muteLabel') }}
                      </Label>
                      <p class="text-xs leading-relaxed text-muted-foreground">
                        {{ t('chat.notifications.muteDescription') }}
                      </p>
                    </div>
                    <Switch
                      :model-value="channel.isMuted"
                      :disabled="mutePending"
                      @update:model-value="emit('toggle-mute')"
                    />
                  </div>
                </div>
              </SheetContent>
            </Sheet>

            <!-- 全局消息搜索 & 通话记录 (B2.2 opt-in) -->
            <Tooltip v-if="props.b22DiscoveryEnabled">
              <TooltipTrigger as-child>
                <Button
                  variant="ghost"
                  size="icon"
                  class="h-8 w-8 rounded-md text-muted-foreground hover:text-foreground"
                  :aria-label="t('b22.search.openAction')"
                  @click="emit('open-global-search')"
                >
                  <Search class="h-4 w-4 text-primary" />
                </Button>
              </TooltipTrigger>
              <TooltipContent>
                <p>{{ t('b22.search.openAction') }}</p>
              </TooltipContent>
            </Tooltip>

            <Tooltip v-if="props.b22DiscoveryEnabled">
              <TooltipTrigger as-child>
                <Button
                  variant="ghost"
                  size="icon"
                  class="h-8 w-8 rounded-md text-muted-foreground hover:text-foreground"
                  :aria-label="t('b22.callHistory.openAction')"
                  @click="emit('open-call-history')"
                >
                  <History class="h-4 w-4" />
                </Button>
              </TooltipTrigger>
              <TooltipContent>
                <p>{{ t('b22.callHistory.openAction') }}</p>
              </TooltipContent>
            </Tooltip>

            <!-- AI 频道摘要 (B2.3 opt-in) -->
            <Tooltip v-if="props.b23AiReadingEnabled">
              <TooltipTrigger as-child>
                <Button
                  variant="ghost"
                  size="icon"
                  class="h-8 w-8 rounded-md text-muted-foreground hover:text-foreground"
                  :aria-label="t('b23.channelDigest.button')"
                  @click="emit('open-channel-digest')"
                >
                  <Sparkles class="h-4 w-4 text-primary" />
                </Button>
              </TooltipTrigger>
              <TooltipContent>
                <p>{{ t('b23.channelDigest.button') }}</p>
              </TooltipContent>
            </Tooltip>

            <!-- 搜索 -->
            <Tooltip>
              <TooltipTrigger as-child>
                <Button
                  variant="ghost"
                  size="icon"
                  class="h-8 w-8 rounded-md text-muted-foreground hover:text-foreground"
                  :class="{ 'bg-accent text-accent-foreground': showSearch }"
                  :aria-label="t('chat.actions.searchMessages')"
                  :aria-expanded="showSearch"
                  @click="toggleSearch"
                >
                  <Search class="h-4 w-4" />
                </Button>
              </TooltipTrigger>
              <TooltipContent>
                <p>{{ t('chat.actions.searchMessages') }}</p>
              </TooltipContent>
            </Tooltip>

            <!-- 成员列表切换 -->
            <Tooltip>
              <TooltipTrigger as-child>
                <Button
                  variant="ghost"
                  size="icon"
                    class="size-8 text-muted-foreground hover:text-foreground lg:hidden"
                    :aria-label="t('chat.actions.showMembers')"
                    :aria-expanded="mobileMemberListOpen"
                  @click="mobileMemberListOpen = true"
                >
                  <PanelRightOpen class="h-4 w-4" />
                </Button>
              </TooltipTrigger>
              <TooltipContent>
                <p>{{ t('chat.actions.showMembers') }}</p>
              </TooltipContent>
            </Tooltip>
            <Tooltip>
              <TooltipTrigger as-child>
                <Button
                  variant="ghost"
                  size="icon"
                    class="hidden size-8 text-muted-foreground hover:text-foreground lg:inline-flex"
                    :aria-label="t(showMemberList ? 'chat.actions.hideMembers' : 'chat.actions.showMembers')"
                    :aria-expanded="showMemberList"
                  :class="{ 'bg-accent text-accent-foreground': showMemberList }"
                  @click="showMemberList = !showMemberList"
                >
                  <component
                    :is="
                      showMemberList
                        ? PanelRightClose
                        : PanelRightOpen
                    "
                    class="h-4 w-4"
                  />
                </Button>
              </TooltipTrigger>
              <TooltipContent>
                <p>
                  {{
                    showMemberList
                      ? t('chat.actions.hideMembers')
                      : t('chat.actions.showMembers')
                  }}
                </p>
              </TooltipContent>
            </Tooltip>
          </TooltipProvider>
        </div>
      </div>

      <ChatRoomChannelStream
        :channel="channel" :messages="messages" :members="members"
        :can-manage="canManage"
        :is-loading="isLoading"
        :message-load-failed="messageLoadFailed"
        :is-sending="isSending"
        :current-user-id="currentUserId"
        :channel-search-active="channelSearchActive"
        :channel-search-keyword="channelSearchKeyword"
        :channel-typing-count="channelTypingCount"
        :channels="channels"
        :b22-discovery-enabled="b22DiscoveryEnabled"
        :composer-revision="composerRevision"
        :send-message="sendMessage"
        :show-search="showSearch"
        :day-key="dayKey" :format-date-separator="formatDateSeparator"
        @load-more="emit('load-more')"
        @retry-history="emit('retry-history')"
        @react="(id: number, emoji: string) => emit('react', id, emoji)"
        @open-thread="emit('open-thread', $event)"
        @edit="emit('edit', $event)"
        @delete="emit('delete', $event)"
        @pin="emit('pin', $event)"
        @search="emit('search', $event)"
        @view-profile="emit('view-profile', $event)"
        @typing-channel="emit('typing-channel', $event)"
      />
    </div>

    <!-- 成员列表 -->
    <ChatMemberList
      v-if="showMemberList"
      :members="members"
      :can-manage="canManage"
      :current-user-id="currentUserId"
      class="hidden lg:flex"
      @message="directSheet?.openDirectMessage($event)"
      @view-profile="member => emit('view-profile', member.id)"
      @kick="userId => emit('kick-member', userId)"
    />

    <Sheet v-model:open="mobileMemberListOpen">
      <SheetContent :side="narrowSheet ? 'bottom' : 'right'" class="flex w-full flex-col p-0 sm:w-80">
        <SheetHeader class="px-4 py-3">
          <SheetTitle class="text-sm font-semibold tracking-tight">
            {{ t('chat.actions.showMembers') }}
          </SheetTitle>
        </SheetHeader>
        <ChatMemberList
          :members="members"
          :can-manage="canManage"
          :current-user-id="currentUserId"
          class="border-l-0"
          @message="directSheet?.openDirectMessage($event)"
          @view-profile="member => emit('view-profile', member.id)"
          @kick="userId => emit('kick-member', userId)"
        />
      </SheetContent>
    </Sheet>

    <Dialog v-model:open="callDialogOpen">
      <DialogContent class="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>
            {{
              callDialogType === 'voice'
                ? t('chat.calls.voiceTitle')
                : t('chat.calls.videoTitle')
            }}
          </DialogTitle>
          <DialogDescription>
            {{ t('chat.calls.chooseMember') }}
          </DialogDescription>
        </DialogHeader>
        <select v-model="callMemberId" :aria-label="t('chat.calls.member')" class="h-9 w-full rounded-md border border-input bg-background px-3 text-sm">
          <option value="">{{ t('chat.calls.member') }}</option>
          <option v-for="member in callMembers" :key="member.id" :value="member.id">
            {{ member.nickname || member.username }}
          </option>
        </select>
        <DialogFooter>
          <Button variant="outline" @click="callDialogOpen = false">
            {{ t('common.cancel') }}
          </Button>
          <Button :disabled="!callMemberId" @click="handleStartCall">
            {{
              callDialogType === 'voice'
                ? t('chat.actions.startVoiceCall')
                : t('chat.actions.startVideoCall')
            }}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>

    <ChatRoomDirectSheet
      ref="directSheet"
      :narrow-sheet="narrowSheet"
      :current-user-id="currentUserId" :current-user-name="currentUserName"
      :direct-messages="directMessages"
      :direct-search-active="directSearchActive"
      :direct-search-keyword="directSearchKeyword"
      :direct-typing="directTyping"
      :last-seen-own-direct-message="lastSeenOwnDirectMessage"
      :is-loading-direct-messages="isLoadingDirectMessages"
      :has-older-direct-messages="hasOlderDirectMessages"
      :loading-older-direct-messages="loadingOlderDirectMessages"
      :composer-revision="composerRevision"
      :send-direct-message="sendDirectMessage"
      :day-key="dayKey" :format-date-separator="formatDateSeparator"
      @load-older-direct-messages="emit('load-older-direct-messages')"
      @direct-search="emit('direct-search', $event)"
      @view-profile="emit('view-profile', $event)"
      @open-direct-message="emit('open-direct-message', $event)"
      @open-direct-message-standalone="emit('open-direct-message-standalone', $event)"
      @delete-direct-message="emit('delete-direct-message', $event)"
      @react-direct-message="(id: number, emoji: string) => emit('react-direct-message', id, emoji)"
      @typing-direct="emit('typing-direct', $event)"
      @direct-visibility="emit('direct-visibility', $event)"
      @direct-message-visible="emit('direct-message-visible', $event)"
      @start-call="(member: ChatMember, mode: CallMode) => emit('start-call', member, mode)"
    />
  </div>
</template>
