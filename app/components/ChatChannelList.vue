<!--
  群组聊天侧边频道列表组件：采用三段式布局（顶部群组切换与管理菜单、中部可折叠分类频道列表、底部当前用户在线状态栏）。
  纯受控展示并向上透传选择群组/频道、分页加载更多群组、创建/编辑/删除频道及静音切换事件，
  当前仅允许点击进入文本（text）与公告（announcement）频道，静音状态下隐藏未读红点计数。
-->
<script setup lang="ts">
import { ref, computed } from 'vue';
import {
  Bell,
  BellOff,
  Check,
  ChevronDown,
  ChevronRight,
  Edit3,
  Hash,
  Lock,
  Megaphone,
  Plus,
  Settings,
  Trash2,
  Users,
  Video,
  Volume2
} from 'lucide-vue-next';
import UserAvatar from '@/components/UserAvatar.vue';
import { Button } from '@/components/ui/button';
import { ScrollArea } from '@/components/ui/scroll-area';
import {
  Collapsible,
  CollapsibleContent,
  CollapsibleTrigger
} from '@/components/ui/collapsible';
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger
} from '@/components/ui/dropdown-menu';
import {
  Tooltip,
  TooltipContent,
  TooltipProvider,
  TooltipTrigger
} from '@/components/ui/tooltip';

const { t } = useAppLocale();

// 频道类型定义
export interface Channel {
  id: number;
  name: string;
  type: 'text' | 'voice' | 'video' | 'announcement';
  isPrivate?: boolean;
  unreadCount?: number;
  isMuted?: boolean;
  lastMessage?: string;
  lastMessageTime?: string;
}

/** 频道分类分组结构，包含归属频道列表及初始折叠标记 */
export interface ChannelCategory {
  id: number;
  name: string;
  channels: Channel[];
  isCollapsed?: boolean;
}

/** 顶部群组切换菜单中的单个群组摘要项 */
export interface ChannelListGroup {
  id: number;
  name: string;
  unreadCount?: number;
}

/**
 * 组件入参：
 * - categories / activeChannelId: 频道分类树与当前激活频道 ID
 * - canManage: 是否展示创建/编辑/删除频道与群组设置入口
 * - isMutePending: 判断指定频道的静音切换请求是否仍在执行，防止连点重复提交
 * - groups / hasMoreGroups / loadingMoreGroups / activeGroupId: 顶部群组切换列表与分页状态
 */
const props = defineProps<{
  categories: ChannelCategory[];
  activeChannelId?: number;
  groupName?: string;
  groupAvatar?: string;
  canManage?: boolean;
  isMutePending?: (channelId: number) => boolean;
  currentUserName?: string;
  groups?: ChannelListGroup[];
  hasMoreGroups?: boolean;
  loadingMoreGroups?: boolean;
  activeGroupId?: number;
}>();

/** 所有业务副作用均通过事件交由父级聊天页面协调处理 */
const emit = defineEmits<{
  (e: 'select', channel: Channel): void;
  (e: 'select-group', groupId: number): void;
  (e: 'load-more-groups'): void;
  (e: 'create-channel', categoryId: number | null): void;
  (e: 'edit-channel', channel: Channel): void;
  (e: 'delete-channel', channelId: number): void;
  (e: 'toggle-mute', channelId: number): void;
  (e: 'toggle-category', categoryId: number): void;
  (e: 'invite-members'): void;
  (e: 'notification-settings'): void;
  (e: 'settings'): void;
}>();

// 折叠状态
const collapsedCategories = ref<Set<number>>(new Set());

// 获取频道图标
const getChannelIcon = (type: Channel['type']) => {
  switch (type) {
    case 'text':
      return Hash;
    case 'voice':
      return Volume2;
    case 'video':
      return Video;
    case 'announcement':
      return Megaphone;
    default:
      return Hash;
  }
};

// 切换分类折叠状态
const toggleCategory = (categoryId: number) => {
  if (collapsedCategories.value.has(categoryId)) {
    collapsedCategories.value.delete(categoryId);
  } else {
    collapsedCategories.value.add(categoryId);
  }
  emit('toggle-category', categoryId);
};

// 是否折叠
const isCollapsed = (categoryId: number) => {
  return collapsedCategories.value.has(categoryId);
};

// 选择频道
/** 仅允许进入文本与公告类频道；语音/视频频道目前仅作占位展示不触发切换 */
const selectChannel = (channel: Channel) => {
  if (
    channel.type === 'text' ||
    channel.type === 'announcement'
  ) {
    emit('select', channel);
  }
};

const currentUserInitials = computed(() => {
  const name = props.currentUserName || t('chat.currentUser.name');
  return name.slice(0, 2);
});
</script>

<template>
  <div class="flex h-full min-h-0 flex-col overflow-hidden bg-transparent">
    <!-- 顶部群组下拉切换器与群组级操作菜单（邀请成员/新建频道/群设置/通知设置） -->
    <div class="shrink-0 p-2">
      <DropdownMenu>
        <DropdownMenuTrigger as-child>
          <Button
            variant="ghost"
            class="h-10 w-full justify-between rounded-xl px-2.5 text-sm font-bold hover:bg-[var(--hover)]"
          >
            <span class="truncate">
              {{ groupName || t('chat.groupFallbackName') }}
            </span>
            <ChevronDown class="h-4 w-4 shrink-0 text-muted-foreground" />
          </Button>
        </DropdownMenuTrigger>
        <DropdownMenuContent class="max-h-[min(70dvh,32rem)] w-60 overflow-y-auto" align="start">
          <template v-if="groups?.length">
            <DropdownMenuItem
              v-for="group in groups"
              :key="group.id"
              @click="emit('select-group', group.id)"
            >
              <Check
                class="h-4 w-4"
                :class="{
                  'opacity-100': group.id === activeGroupId,
                  'opacity-0': group.id !== activeGroupId
                }"
              />
              <span class="min-w-0 flex-1 truncate">
                {{ group.name }}
              </span>
              <span
                v-if="group.unreadCount"
                class="ml-2 inline-flex h-4 min-w-[16px] items-center justify-center rounded-full bg-primary px-1 text-[10px] font-medium tabular-nums text-primary-foreground"
              >
                {{ group.unreadCount > 99 ? '99+' : group.unreadCount }}
              </span>
            </DropdownMenuItem>
            <DropdownMenuSeparator />
          </template>
          <DropdownMenuItem
            v-if="hasMoreGroups"
            :disabled="loadingMoreGroups"
            @select.prevent="emit('load-more-groups')"
          >
            {{ t('chat.actions.loadMoreGroups') }}
          </DropdownMenuItem>
          <DropdownMenuItem @click="emit('invite-members')">
            <Users class="h-4 w-4" />
            {{ t('chat.actions.inviteMembers') }}
          </DropdownMenuItem>
          <DropdownMenuItem v-if="canManage" @click="emit('create-channel', null)">
            <Plus class="h-4 w-4" />
            {{ t('chat.actions.createChannel') }}
          </DropdownMenuItem>
          <DropdownMenuItem
            v-if="canManage"
            @click="emit('settings')"
          >
            <Settings class="h-4 w-4" />
            {{ t('chat.actions.chatSettings') }}
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem @click="emit('notification-settings')">
            <Bell class="h-4 w-4" />
            {{ t('chat.actions.notificationSettings') }}
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
    </div>

    <!-- 中部可滚动频道分类树：每个分类支持展开折叠，每个频道行内嵌静音与管理菜单 -->
    <ScrollArea class="min-h-0 flex-1">
      <div class="p-2">
        <div
          v-for="category in categories"
          :key="category.id"
          class="mb-3 last:mb-0"
        >
          <Collapsible :open="!isCollapsed(category.id)">
            <div
              class="group/cat flex items-center justify-between rounded-md px-1 py-1 transition-colors hover:bg-accent/40"
            >
              <CollapsibleTrigger as-child>
                <button
                  type="button"
                  class="flex flex-1 items-center gap-1 text-[11px] font-semibold uppercase tracking-wider text-muted-foreground transition-colors hover:text-foreground"
                  @click="toggleCategory(category.id)"
                >
                  <ChevronRight
                    class="h-3 w-3 transition-transform"
                    :class="{ 'rotate-90': !isCollapsed(category.id) }"
                  />
                  <span class="truncate">{{ category.name }}</span>
                </button>
              </CollapsibleTrigger>

              <TooltipProvider v-if="canManage">
                <Tooltip>
                  <TooltipTrigger as-child>
                    <Button
                      variant="ghost"
                      size="icon"
                      class="size-7 text-muted-foreground"
                      :aria-label="t('chat.actions.createChannel')"
                      @click.stop="emit('create-channel', category.id)"
                    >
                      <Plus class="h-3 w-3" />
                    </Button>
                  </TooltipTrigger>
                  <TooltipContent side="top">
                    <p>{{ t('chat.actions.createChannel') }}</p>
                  </TooltipContent>
                </Tooltip>
              </TooltipProvider>
            </div>

            <CollapsibleContent>
              <div class="mt-0.5 space-y-px">
                <button
                  v-for="channel in category.channels"
                  :key="channel.id"
                  type="button"
                  data-chat-channel-button="true"
                  class="group/ch relative flex w-full items-center gap-2 rounded-xl px-2.5 py-2 text-left transition-colors"
                  :class="[
                    activeChannelId === channel.id
                      ? 'bg-secondary font-semibold text-foreground'
                      : 'text-muted-foreground hover:bg-[var(--hover)] hover:text-foreground'
                  ]"
                  @click="selectChannel(channel)"
                >
                  <component
                    :is="getChannelIcon(channel.type)"
                    class="h-4 w-4 shrink-0"
                    :class="{ 'opacity-60': channel.isMuted }"
                  />
                  <Lock
                    v-if="channel.isPrivate"
                    class="h-3 w-3 shrink-0 text-muted-foreground"
                  />
                  <span
                    class="min-w-0 flex-1 truncate text-sm"
                    :class="{ 'font-medium text-foreground': channel.unreadCount }"
                  >
                    {{ channel.name }}
                  </span>
                  <BellOff
                    v-if="channel.isMuted"
                    class="h-3 w-3 shrink-0 text-muted-foreground"
                  />
                  <span
                    v-if="channel.unreadCount && !channel.isMuted"
                    class="inline-flex h-4 min-w-[16px] items-center justify-center rounded-full bg-primary/14 px-1.5 text-[10px] font-semibold tabular-nums text-primary"
                  >
                    {{ channel.unreadCount > 99 ? '99+' : channel.unreadCount }}
                  </span>

                  <DropdownMenu>
                    <DropdownMenuTrigger as-child>
                      <Button
                        variant="ghost"
                        size="icon"
                        class="size-7 text-muted-foreground"
                        :aria-label="t('common.more')"
                        @click.stop
                      >
                        <Settings class="h-3 w-3" />
                      </Button>
                    </DropdownMenuTrigger>
                    <DropdownMenuContent align="end" class="w-44">
                      <DropdownMenuItem
                        :disabled="isMutePending?.(channel.id)"
                        @click.stop="emit('toggle-mute', channel.id)"
                      >
                        <component
                          :is="channel.isMuted ? Bell : BellOff"
                          class="h-4 w-4"
                        />
                        {{
                          channel.isMuted
                            ? t('chat.actions.unmuteChannel')
                            : t('chat.actions.muteChannel')
                        }}
                      </DropdownMenuItem>
                      <template v-if="canManage">
                        <DropdownMenuSeparator />
                        <DropdownMenuItem
                          @click.stop="emit('edit-channel', channel)"
                        >
                          <Edit3 class="h-4 w-4" />
                          {{ t('chat.actions.editChannel') }}
                        </DropdownMenuItem>
                        <DropdownMenuItem
                          class="text-destructive focus:text-destructive"
                          @click.stop="emit('delete-channel', channel.id)"
                        >
                          <Trash2 class="h-4 w-4" />
                          {{ t('chat.actions.deleteChannel') }}
                        </DropdownMenuItem>
                      </template>
                    </DropdownMenuContent>
                  </DropdownMenu>
                </button>
              </div>
            </CollapsibleContent>
          </Collapsible>
        </div>
      </div>
    </ScrollArea>

    <!-- 底部当前用户头像、在线状态与快捷设置入口 -->
    <div
      class="shrink-0 p-2"
    >
      <div
        class="flex items-center gap-2.5 rounded-xl p-2 transition-colors hover:bg-[var(--hover)]"
      >
        <div class="relative shrink-0">
          <UserAvatar
            :name="currentUserName || t('chat.currentUser.name')"
            size="sm"
          />
          <span
            class="absolute bottom-0 right-0 h-2.5 w-2.5 rounded-full bg-emerald-500 ring-2 ring-background"
          />
        </div>
        <div class="min-w-0 flex-1">
          <div class="truncate text-sm font-medium">
            {{ currentUserName || t('chat.currentUser.name') }}
          </div>
          <div class="text-xs text-muted-foreground">
            {{ t('chat.status.online') }}
          </div>
        </div>
        <TooltipProvider>
          <Tooltip>
            <TooltipTrigger as-child>
              <Button
                variant="ghost"
                size="icon"
                  class="size-7 text-muted-foreground hover:text-foreground"
                  :aria-label="t('chat.actions.userSettings')"
              >
                <Settings class="h-4 w-4" />
              </Button>
            </TooltipTrigger>
            <TooltipContent side="top">
              <p>{{ t('chat.actions.userSettings') }}</p>
            </TooltipContent>
          </Tooltip>
        </TooltipProvider>
      </div>
    </div>
  </div>
</template>
