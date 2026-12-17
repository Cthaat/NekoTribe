<!--
  站内通知中心主容器组件（NotificationMail）。
  负责整合吸顶操作栏、胶囊主标签筛选、下拉文件夹视图切换、防抖关键词检索、通知流展示及详情弹窗；
  上游通知页传入列表与加载状态并消费 filter-change / read-mail / delete-mail 等事件，下游协同 MailList、MailDisplay 与 UnreadSummaryBadges。
-->
<script lang="ts" setup>
import { refDebounced } from '@vueuse/core';
import { Icon } from '@iconify/vue';
import {
  Bell,
  CheckCheck,
  Inbox,
  ListChecks,
  MoreHorizontal,
  RefreshCw,
  Search,
  Trash2,
  X
} from 'lucide-vue-next';
import { computed, ref, watch } from 'vue';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import {
  Dialog,
  DialogContent
} from '@/components/ui/dialog';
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
import UnreadSummaryBadges from '@/components/UnreadSummaryBadges.vue';
import MailDisplay from '@/components/MailDisplay.vue';
import MailList from '@/components/MailList.vue';
import AppEmptyState from '@/components/app/AppEmptyState.vue';
import { Skeleton } from '@/components/ui/skeleton';
import type { MailItem } from './mail/types';

/** 服务端支持的通知文件夹与类型视图枚举 */
type MailView =
  | 'inbox'
  | 'unread'
  | 'like'
  | 'comment'
  | 'retweet'
  | 'follow'
  | 'mention'
  | 'login_alert'
  | 'system'
  | 'trash';

/** 顶部四个快捷胶囊标签页标识 */
type PrimaryTab = 'all' | 'unread' | 'mentions' | 'system';

/** 向上游通知页同步的服务端查询过滤参数 */
interface MailFilterPayload {
  type: string;
  unreadOnly: boolean;
  showDeleted: boolean;
}

/** 通知中心容器组件入参定义 */
interface MailProps {
  accounts?: {
    label: string;
    email: string;
    icon: string;
  }[];
  mails: MailItem[];
  defaultLayout?: number[];
  defaultCollapsed?: boolean;
  navCollapsedSize?: number;
  loadMore?: () => void;
  isTrashView?: boolean;
  loading?: boolean;
  markingListed?: boolean;
}

defineOptions({
  name: 'NotificationMail'
});

const emit = defineEmits<{
  (
    e: 'read-mail' | 'delete-mail' | 'restore-mail',
    mailId: string
  ): void;
  (
    e: 'set-read-status',
    payload: { mailId: string; read: boolean }
  ): void;
  (e: 'mark-all-read' | 'refresh'): void;
  (e: 'mark-listed-read', mailIds: string[]): void;
  (e: 'filter-change', filters: MailFilterPayload): void;
}>();

const props = withDefaults(defineProps<MailProps>(), {
  accounts: () => [],
  defaultCollapsed: false,
  defaultLayout: () => [265, 440, 655],
  navCollapsedSize: 4,
  loadMore: undefined,
  isTrashView: false,
  loading: false
});

const { t } = useAppLocale();
// 控制是否展示顶部细分未读汇总徽章（开启时隐藏标题旁的简单未读数字）
const unreadSummaryEnabled = String(useRuntimeConfig().public.unreadSummaryEnabled) === 'true';
// 当前选中通知 ID、详情弹窗开关、搜索框状态及 250ms 防抖查询词
const selectedMail = ref<string | undefined>(
  props.mails[0]?.id ? String(props.mails[0]?.id) : undefined
);
const isDetailOpen = ref(false);
const searchOpen = ref(false);
const searchValue = ref('');
const debouncedSearch = refDebounced(searchValue, 250);
// 当前服务端视图、已读维度标签及客户端二次归类维度
const currentView = ref<MailView>('inbox');
const activeTab = ref<'all' | 'unread'>('all');
const clientCategory = ref<'all' | 'mentions' | 'system'>('all');

/** 全部通知文件夹视图配置表，映射到本地化名称、图标及服务端查询参数 */
const viewOptions = computed<
  Array<{
    value: MailView;
    title: string;
    icon: string;
    type: string;
    showDeleted?: boolean;
    forceUnread?: boolean;
  }>
>(() => [
  {
    value: 'inbox',
    title: t('mail.folders.inbox'),
    icon: 'lucide:inbox',
    type: 'all'
  },
  {
    value: 'unread',
    title: t('mail.folders.unread'),
    icon: 'lucide:mail-warning',
    type: 'all',
    forceUnread: true
  },
  {
    value: 'like',
    title: t('mail.folders.likes'),
    icon: 'lucide:heart',
    type: 'like'
  },
  {
    value: 'comment',
    title: t('mail.folders.comments'),
    icon: 'lucide:message-circle',
    type: 'comment'
  },
  {
    value: 'retweet',
    title: t('mail.folders.retweets'),
    icon: 'lucide:repeat-2',
    type: 'retweet'
  },
  {
    value: 'follow',
    title: t('mail.folders.follows'),
    icon: 'lucide:user-plus',
    type: 'follow'
  },
  {
    value: 'mention',
    title: t('mail.folders.mentions'),
    icon: 'lucide:at-sign',
    type: 'mention'
  },
  {
    value: 'login_alert',
    title: t('mail.folders.security'),
    icon: 'lucide:shield-alert',
    type: 'login_alert'
  },
  {
    value: 'system',
    title: t('mail.folders.system'),
    icon: 'lucide:bell',
    type: 'system'
  },
  {
    value: 'trash',
    title: t('mail.folders.trash'),
    icon: 'lucide:trash-2',
    type: 'all',
    showDeleted: true
  }
]);

/** 当前激活视图对应的配置项，找不到时兜底回退到收件箱 */
const currentViewOption = computed(
  () =>
    viewOptions.value.find(option => option.value === currentView.value) ??
    viewOptions.value[0]
);

/** 判断当前是否处于回收站模式（组件内切换或外部 prop 指定均可生效） */
const isCurrentTrashView = computed(
  () => currentView.value === 'trash' || props.isTrashView
);

/**
 * 在服务端已返回列表上执行客户端二次过滤：
 * 1) 按胶囊标签归类（mentions 聚合提及与各类评论回复，system 聚合系统与安全告警）；
 * 2) 按防抖关键词跨发送者、标题、正文及关联预览文本做大小写不敏感匹配。
 */
const filteredMailList = computed(() => {
  let output: MailItem[] = props.mails;
  if (clientCategory.value === 'mentions') {
    output = output.filter(item =>
      ['mention', 'comment', 'reply', 'group_comment'].includes(item.type)
    );
  } else if (clientCategory.value === 'system') {
    output = output.filter(item =>
      ['system', 'login_alert', 'security'].includes(item.type)
    );
  }

  const normalizedSearch = debouncedSearch.value?.trim().toLowerCase();
  if (!normalizedSearch) return output;

  return output.filter(item => {
    const searchableText = [
      item.name,
      item.email,
      item.subject,
      item.text,
      item.typeLabel,
      item.primaryPreview?.text,
      item.secondaryPreview?.text
    ]
      .filter((value): value is string => Boolean(value))
      .join(' ')
      .toLowerCase();
    return searchableText.includes(normalizedSearch);
  });
});

/** 当前过滤结果中的未读子集 */
const unreadMailList = computed(() =>
  filteredMailList.value.filter(item => !item.read)
);

/** 实际渲染给 MailList 的通知列表 */
const displayList = computed(() =>
  activeTab.value === 'unread' ? unreadMailList.value : filteredMailList.value
);

/** 仅在非加载态、非批量提交中、非回收站且当前可见列表存在未读项时允许“标当前列表为已读” */
const canMarkListed = computed(
  () =>
    !props.loading &&
    !props.markingListed &&
    !isCurrentTrashView.value &&
    unreadMailList.value.length > 0
);

/** 派发批量标记事件，仅提交当前可见过滤结果中的未读通知 ID */
function markListedRead() {
  if (canMarkListed.value) {
    emit(
      'mark-listed-read',
      unreadMailList.value.map(item => item.id)
    );
  }
}

/** 根据 selectedMail ID 解析详情弹窗所需的完整通知对象 */
const selectedMailData = computed(() =>
  props.mails.find(item => item.id === selectedMail.value)
);

/** 将视图与已读标签组合转换为服务端筛选契约并向上派发 */
function emitFilterChange(
  view = currentView.value,
  tab = activeTab.value
) {
  const option =
    viewOptions.value.find(item => item.value === view) ??
    viewOptions.value[0];
  if (!option) return;

  emit('filter-change', {
    type: option.type,
    unreadOnly: Boolean(option.forceUnread) || tab === 'unread',
    showDeleted: Boolean(option.showDeleted)
  });
}

/** 切换下拉菜单中的文件夹视图或回收站，重置客户端二级分类与选中态并触发服务端拉取 */
function handleNavClick(value: string) {
  const nextView = viewOptions.value.find(
    option => option.value === value
  )?.value;
  if (!nextView) return;

  currentView.value = nextView;
  clientCategory.value = 'all';
  activeTab.value = nextView === 'unread' ? 'unread' : 'all';
  selectedMail.value = undefined;
  emitFilterChange(nextView, activeTab.value);
}

/** 计算顶部四个胶囊标签页中当前应高亮的标签 */
const activePrimaryTab = computed<PrimaryTab>(() => {
  if (activeTab.value === 'unread' || currentView.value === 'unread') {
    return 'unread';
  }
  if (clientCategory.value === 'mentions') return 'mentions';
  if (clientCategory.value === 'system') return 'system';
  return 'all';
});

/**
 * 切换顶部胶囊主标签页：
 * - 切往 unread 始终请求服务端未读视图；
 * - 切往 all/mentions/system 时仅在之前处于非收件箱或未读过滤态下才请求服务端重置，否则纯客户端切换。
 */
function selectPrimaryTab(tab: PrimaryTab) {
  selectedMail.value = undefined;
  if (tab === 'unread') {
    currentView.value = 'inbox';
    clientCategory.value = 'all';
    activeTab.value = 'unread';
    emitFilterChange('inbox', 'unread');
    return;
  }

  // 判断当前底层数据集是否不是完整的收件箱全量数据
  const needsServerReset =
    currentView.value !== 'inbox' || activeTab.value !== 'all';
  currentView.value = 'inbox';
  activeTab.value = 'all';
  clientCategory.value =
    tab === 'mentions' ? 'mentions' : tab === 'system' ? 'system' : 'all';
  if (needsServerReset) {
    emitFilterChange('inbox', 'all');
  }
}

defineExpose({
  currentView
});

/** 转发列表项点击后的已读标记事件 */
function handleReadMail(mailId: string) {
  emit('read-mail', mailId);
}

/** 选中指定通知并弹出详情模态框 */
function handleOpenDetails(mailId: string) {
  selectedMail.value = mailId;
  isDetailOpen.value = true;
}

// 过滤后的列表变化时保持选中项有效；若原选中项已不在列表中则回退至首条
watch(
  filteredMailList,
  items => {
    if (
      selectedMail.value &&
      items.some(item => item.id === selectedMail.value)
    ) {
      return;
    }
    selectedMail.value = items[0]?.id;
  },
  { immediate: true }
);
</script>

<template>
  <TooltipProvider :delay-duration="0">
    <div class="flex min-h-dvh flex-col bg-background">
      <!-- Sticky Frosted Header + Capsule Tabs -->
      <header
        class="sticky top-0 z-20 bg-[var(--glass-bg)] backdrop-blur-md"
      >
        <div class="flex items-center justify-between gap-2 px-4 py-2.5">
          <div class="flex min-w-0 items-center gap-2">
            <h1 class="truncate text-lg font-bold tracking-tight text-foreground">
              {{
                isCurrentTrashView
                  ? t('mail.folders.trash')
                  : currentView !== 'inbox' && currentView !== 'unread'
                    ? currentViewOption?.title
                    : t('nav.main.notifications')
              }}
            </h1>
            <span
              v-if="!unreadSummaryEnabled && unreadMailList.length > 0 && !isCurrentTrashView"
              class="inline-flex h-5 items-center rounded-full bg-primary/12 px-2 text-xs font-bold tabular-nums text-primary"
            >
              {{ unreadMailList.length }}
            </span>
          </div>

          <div class="flex shrink-0 items-center gap-1">
            <Tooltip>
              <TooltipTrigger as-child>
                <Button
                  variant="ghost"
                  size="icon"
                  class="size-9 rounded-full text-muted-foreground hover:bg-[var(--hover)] hover:text-foreground"
                  :aria-label="t(searchOpen ? 'common.close' : 'common.search')"
                  :aria-expanded="searchOpen"
                  @click="searchOpen = !searchOpen"
                >
                  <X v-if="searchOpen" class="size-4" />
                  <Search v-else class="size-4" />
                </Button>
              </TooltipTrigger>
              <TooltipContent>{{ t('mail.searchPlaceholder') }}</TooltipContent>
            </Tooltip>

            <Tooltip>
              <TooltipTrigger as-child>
                <Button
                  variant="ghost"
                  size="icon"
                  class="size-9 rounded-full transition-colors"
                  :class="
                    isCurrentTrashView
                      ? 'bg-primary/12 text-primary'
                      : 'text-muted-foreground hover:bg-[var(--hover)] hover:text-foreground'
                  "
                  :aria-label="t(isCurrentTrashView ? 'mail.folders.inbox' : 'mail.folders.trash')"
                  @click="handleNavClick(isCurrentTrashView ? 'inbox' : 'trash')"
                >
                  <Inbox v-if="isCurrentTrashView" class="size-4" />
                  <Trash2 v-else class="size-4" />
                </Button>
              </TooltipTrigger>
              <TooltipContent>
                {{ isCurrentTrashView ? t('mail.folders.inbox') : t('mail.folders.trash') }}
              </TooltipContent>
            </Tooltip>

            <Button
              variant="ghost"
              size="sm"
              class="h-9 gap-1.5 rounded-full px-3 text-xs font-semibold text-primary hover:bg-primary/10"
              :disabled="props.loading || isCurrentTrashView"
              @click="emit('mark-all-read')"
            >
              <CheckCheck class="size-4" />
              <span class="hidden sm:inline">{{ t('mail.actions.markAllRead') }}</span>
            </Button>

            <DropdownMenu>
              <DropdownMenuTrigger as-child>
                <Button
                  variant="ghost"
                  size="icon"
                  class="size-9 rounded-full text-muted-foreground hover:bg-[var(--hover)] hover:text-foreground"
                  :aria-label="t('mail.display.more')"
                >
                  <MoreHorizontal class="size-4" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" class="w-52 rounded-2xl p-1.5">
                <DropdownMenuItem
                  :disabled="props.loading"
                  @select="emit('refresh')"
                >
                  <RefreshCw class="mr-2 size-4" :class="{ 'animate-spin': props.loading }" />
                  <span>{{ t('mail.actions.refresh') }}</span>
                </DropdownMenuItem>
                <DropdownMenuItem
                  :disabled="!canMarkListed"
                  @select="markListedRead"
                >
                  <ListChecks class="mr-2 size-4" />
                  <span>{{ t('notifications.mail.markListedRead') }}</span>
                </DropdownMenuItem>
                <DropdownMenuSeparator />
                <DropdownMenuItem
                  v-for="option in viewOptions"
                  :key="option.value"
                  @select="handleNavClick(option.value)"
                >
                  <Icon :icon="option.icon" class="mr-2 size-4" />
                  <span :class="currentView === option.value ? 'font-bold text-primary' : ''">
                    {{ option.title }}
                  </span>
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          </div>
        </div>

        <div v-if="searchOpen || searchValue" class="px-4 pb-2.5">
          <div class="relative">
            <Search
              class="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground"
            />
            <Input
              v-model="searchValue"
              :placeholder="t('mail.searchPlaceholder')"
              class="h-9 rounded-full border-[var(--divider)] bg-secondary/50 pl-9 pr-4 text-sm shadow-none"
            />
          </div>
        </div>

        <!-- 4 Capsule Filter Tabs -->
        <div
          v-if="!isCurrentTrashView"
          class="px-3 pb-2.5 sm:px-4"
        >
          <div
            role="tablist"
            class="flex items-center gap-1 rounded-full bg-secondary p-1"
          >
            <button
              v-for="tab in ([
                { key: 'all', label: t('mail.tabs.all') },
                { key: 'unread', label: t('mail.tabs.unread') },
                { key: 'mentions', label: t('mail.tabs.mentions') },
                { key: 'system', label: t('mail.tabs.system') }
              ] as const)"
              :key="tab.key"
              type="button"
              role="tab"
              :aria-selected="activePrimaryTab === tab.key"
              class="flex-1 rounded-full py-1.5 text-center text-[13px] transition-all duration-200"
              :class="
                activePrimaryTab === tab.key && (currentView === 'inbox' || currentView === 'unread')
                  ? 'bg-card font-semibold text-foreground shadow-xs dark:shadow-none'
                  : 'font-medium text-muted-foreground hover:text-foreground'
              "
              @click="selectPrimaryTab(tab.key)"
            >
              <span>{{ tab.label }}</span>
            </button>
          </div>
        </div>
      </header>

      <UnreadSummaryBadges v-if="unreadSummaryEnabled && !isCurrentTrashView" />

      <!-- Stream Content -->
      <MotionSkeletonSwap>
      <div aria-busy="true" v-if="props.loading && displayList.length === 0" class="space-y-2.5 px-3 py-3 sm:px-4">
        <div v-for="i in 4" :key="i" class="flex gap-3 rounded-[18px] bg-card px-4 py-3.5">
          <Skeleton class="size-8 rounded-full" />
          <div class="flex-1 space-y-2"><Skeleton class="h-4 w-1/3" /><Skeleton class="h-3 w-3/4" /></div>
        </div>
      </div>

      <div
        v-else-if="displayList.length === 0"
        class="px-3 py-8 sm:px-4"
      >
        <AppEmptyState :title="t('mail.display.noSelection')" compact />
      </div>

      <MailList
        v-else
        v-model:selected-mail="selectedMail"
        :items="displayList"
        :load-more="props.loadMore"
        :is-trash-view="isCurrentTrashView"
        @read-mail="handleReadMail"
        @open-details="handleOpenDetails"
        @set-read-status="emit('set-read-status', $event)"
        @delete-mail="emit('delete-mail', $event)"
        @restore-mail="emit('restore-mail', $event)"
      />

      </MotionSkeletonSwap>

      <!-- Detail Modal -->
      <Dialog v-model:open="isDetailOpen">
        <DialogContent class="max-h-[85dvh] max-w-xl overflow-hidden rounded-2xl border-[var(--divider)] p-0">
          <MailDisplay
            :mail="selectedMailData"
            :is-trash-view="isCurrentTrashView"
            @delete-mail="id => { emit('delete-mail', id); isDetailOpen = false; }"
            @restore-mail="id => { emit('restore-mail', id); isDetailOpen = false; }"
            @set-read-status="emit('set-read-status', $event)"
          />
        </DialogContent>
      </Dialog>
    </div>
  </TooltipProvider>
</template>
