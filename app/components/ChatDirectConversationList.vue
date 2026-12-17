<!--
  文件职责：私信会话列表组件，渲染用户的一对一私信会话条目、在线状态、未读角标与分页控制。
  核心流程：根据加载态与列表长度在骨架屏、空状态引导及会话列表间切换，并对参与者信息与时间戳做展示归一化。
  上下游交互：接收父组件传入的 conversations/activeConversationId/分页状态，向上派发 select、view-profile 与 change-page 事件。
-->
<script setup lang="ts">
import { computed } from 'vue';
import { MessageCircle } from 'lucide-vue-next';
import UserAvatar from '@/components/UserAvatar.vue';
import { ScrollArea } from '@/components/ui/scroll-area';
import { Skeleton } from '@/components/ui/skeleton';
import { Button } from '@/components/ui/button';
import type { V2DirectConversation } from '@/types/v2';
import { normalizeAvatarUrl } from '@/utils/assets';

/** 组件入参：私信会话列表、当前选中会话及分页加载状态 */
const props = defineProps<{
  conversations: V2DirectConversation[];
  activeConversationId?: number | null;
  isLoading?: boolean;
  page?: number;
  hasNext?: boolean;
}>();

/** 组件事件：选中会话、查看对方主页、切换分页 */
const emit = defineEmits<{
  (e: 'select', conversation: V2DirectConversation): void;
  (e: 'view-profile', userId: number): void;
  (e: 'change-page', page: number): void;
}>();

const { t, locale } = useAppLocale();
const localePath = useLocalePath();

/** 是否存在可展示的私信会话，用于驱动骨架屏与空状态分支 */
const hasConversations = computed(
  () => props.conversations.length > 0
);

/** 获取会话对端展示名称，优先昵称并回退用户名 */
function participantName(
  conversation: V2DirectConversation
): string {
  const participant = conversation.participant;
  return participant.display_name || participant.username;
}

/** 提取对端名称前两个字符作为头像文字兜底 */
function initials(conversation: V2DirectConversation): string {
  return participantName(conversation).trim().slice(0, 2) || '?';
}

/** 规范化对端头像资源 URL */
function participantAvatar(
  conversation: V2DirectConversation
): string {
  return normalizeAvatarUrl(conversation.participant.avatar_url);
}

/** 提取会话对端用户 ID，用于跳转资料页及头像占位种子 */
function participantUserId(
  conversation: V2DirectConversation
): number {
  return conversation.participant.user_id;
}

/**
 * 将最近活跃时间格式化为本地 24/12 小时制时分文本。
 * 缺失或非法日期字符串时返回空串，避免界面渲染 Invalid Date。
 */
function formatConversationTime(value: string | undefined): string {
  if (!value) return '';
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) return '';
  return date.toLocaleTimeString(
    locale.value === 'en' ? 'en-US' : 'zh-CN',
    {
      hour: '2-digit',
      minute: '2-digit'
    }
  );
}
</script>

<template>
  <div class="flex h-full min-h-0 flex-col overflow-hidden bg-transparent">
    <ScrollArea class="min-h-0 flex-1">
      <MotionSkeletonSwap class="p-2">
        <div v-if="isLoading && !hasConversations" aria-busy="true" class="space-y-1">
          <div
            v-for="item in 4"
            :key="item"
            class="flex items-center gap-3 px-4 py-3"
          >
            <Skeleton class="h-[52px] w-[52px] rounded-full" />
            <div class="min-w-0 flex-1 space-y-2">
              <Skeleton class="h-3.5 w-28" />
              <Skeleton class="h-3 w-40" />
            </div>
          </div>
        </div>

        <div
          v-else-if="!hasConversations"
          class="mx-auto my-8 flex max-w-[15rem] flex-col items-center justify-center rounded-2xl bg-[var(--hover)] px-4 py-8 text-center"
        >
          <div class="mb-3 flex h-11 w-11 items-center justify-center rounded-full bg-primary/10 text-primary">
            <MessageCircle class="h-5 w-5" />
          </div>
          <p class="text-xs leading-relaxed text-muted-foreground">
            {{ t('chat.directConversations.empty') }}
          </p>
          <NuxtLink
            :to="localePath('/?feed=trending')"
            class="mt-4 inline-flex h-8 items-center rounded-full bg-primary px-4 text-xs font-medium text-primary-foreground transition-opacity hover:opacity-90"
          >
            {{ t('nav.main.discover') }}
          </NuxtLink>
        </div>

        <div v-else class="space-y-1">
          <div
            v-for="conversation in conversations"
            :key="conversation.conversation_id"
            role="button"
            tabindex="0"
            class="group/conv relative flex w-full items-center gap-3 rounded-2xl px-3 py-2.5 text-left transition-colors"
            :class="[
              conversation.conversation_id === activeConversationId
                ? 'bg-secondary text-foreground'
                : 'text-foreground hover:bg-[var(--hover)]'
            ]"
            @click="emit('select', conversation)"
            @keydown.enter.prevent="emit('select', conversation)"
            @keydown.space.prevent="emit('select', conversation)"
          >
            <!-- 头像按钮阻止冒泡，避免查看用户资料时同时切换当前激活会话 -->
            <button
              type="button"
              class="relative shrink-0 rounded-full focus:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2"
              :aria-label="participantName(conversation)"
              @click.stop="
                emit(
                  'view-profile',
                  participantUserId(conversation)
                )
              "
            >
              <UserAvatar
                :src="participantAvatar(conversation)"
                :name="participantName(conversation)"
                :username="conversation.participant.username"
                :seed="participantUserId(conversation)"
                class="!h-[52px] !w-[52px] text-base"
              />
              <span
                v-if="conversation.participant.online_status === 'online'"
                class="absolute right-0 bottom-0 size-3.5 rounded-full bg-emerald-500 ring-2 ring-background"
              />
            </button>

            <div class="min-w-0 flex-1">
              <div class="flex items-center gap-2">
                <span
                  class="min-w-0 flex-1 truncate text-sm"
                  :class="conversation.unread_count > 0 ? 'font-bold text-foreground' : 'font-semibold'"
                >
                  {{ participantName(conversation) }}
                </span>
                <span
                  class="shrink-0 text-[11px] tabular-nums"
                  :class="conversation.unread_count > 0 ? 'font-semibold text-primary' : 'text-muted-foreground'"
                >
                  {{
                    formatConversationTime(
                      conversation.last_message?.created_at ||
                        conversation.updated_at
                    )
                  }}
                </span>
              </div>
              <div class="mt-1 flex items-center gap-2">
                <span
                  class="min-w-0 flex-1 truncate text-xs"
                  :class="
                    conversation.unread_count > 0
                      ? 'font-medium text-foreground'
                      : 'text-muted-foreground'
                  "
                >
                  {{
                    conversation.last_message
                      ? conversation.last_message.content.trim() || t('chat.directConversations.attachment')
                      : t('chat.directConversations.noMessages')
                  }}
                </span>
                <span
                  v-if="conversation.unread_count > 0"
                  class="inline-flex h-5 min-w-[20px] shrink-0 items-center justify-center rounded-full bg-primary/14 px-1.5 text-[11px] font-semibold tabular-nums text-primary"
                >
                  {{
                    conversation.unread_count > 99
                      ? '99+'
                      : conversation.unread_count
                  }}
                </span>
              </div>
            </div>
          </div>
        </div>
      </MotionSkeletonSwap>
    </ScrollArea>
    <!-- 分页导航：仅在非首页或存在下一页时显示 -->
    <div v-if="(page ?? 1) > 1 || hasNext" class="flex shrink-0 flex-wrap justify-center gap-1 px-2 py-1.5">
      <Button v-if="(page ?? 1) > 1" size="sm" variant="ghost" :disabled="isLoading" @click="emit('change-page', (page ?? 1) - 1)">{{ t('chat.directConversations.previousPage') }}</Button>
      <Button v-if="hasNext" size="sm" variant="ghost" :disabled="isLoading" @click="emit('change-page', (page ?? 1) + 1)">{{ t('chat.directConversations.nextPage') }}</Button>
    </div>
  </div>
</template>
