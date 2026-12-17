<!--
  全局搜索栏与下拉联想面板：支持回车跳转帖子全文搜索、250ms 防抖的实时用户搜索、
  已登录态下的推荐用户展示，以及基于 localStorage 的最近搜索词管理（最多保留 6 条）。
  同时双向同步 /tweet/search/:search 路由参数与 ?people= 深链，并通过自增请求序号和 authQueueFor
  确保身份切换或登出后不会展示旧账号的用户检索结果。
-->
<script setup lang="ts">
import {
  computed,
  nextTick,
  onMounted,
  onBeforeUnmount,
  ref,
  watch
} from 'vue';
import { useRoute } from 'vue-router';
import { useNuxtApp } from '#app';
import { CheckCircle2, Clock, Search, UserRound, X } from 'lucide-vue-next';
import UserAvatar from '@/components/UserAvatar.vue';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import {
  Popover,
  PopoverAnchor,
  PopoverContent
} from '@/components/ui/popover';
import { ScrollArea } from '@/components/ui/scroll-area';
import { Skeleton } from '@/components/ui/skeleton';
import { v2RecommendedUsers, v2SearchUsers } from '@/services/users';
import { authQueueFor } from '@/services/auth-request-queue';
import { usePreferenceStore } from '@/stores/user';
import type { PublicUserVM } from '@/types/users';

/** 触发远端用户联想搜索所需的最小关键词长度 */
const MIN_QUERY_LENGTH = 2;

const { t, locale } = useAppLocale();
const localePath = useLocalePath();
const route = useRoute();
const queue = authQueueFor(useNuxtApp());
const preferences = usePreferenceStore();
const identityChanging = ref(queue.isIdentityChanging);
/** 仅在认证稳定且存在有效用户 ID 时允许请求用户检索与推荐列表 */
const signedIn = computed(() => !identityChanging.value && preferences.preferences.user.id > 0);

// 搜索框状态、浮层可见性、推荐模式标记与 DOM 锚点引用
const searchQuery = ref('');
const users = ref<PublicUserVM[]>([]);
const isPopoverOpen = ref(false);
const isSearchingUsers = ref(false);
const searchError = ref('');
// 标记当前输入变化来自路由回填，避免从搜索结果页同步关键词时意外弹出联想浮层
const isSyncingRouteSearch = ref(false);
const showingRecommendations = ref(false);
const resultList = ref<HTMLElement | null>(null);
const anchorContainerRef = ref<HTMLElement | null>(null);

// 防抖定时器与请求序列号，用于丢弃竞态返回的历史用户检索结果
let searchTimer: ReturnType<typeof setTimeout> | null = null;
let searchRequestId = 0;

const trimmedQuery = computed(() => searchQuery.value.trim());
const canSearchUsers = computed(
  () => trimmedQuery.value.length >= MIN_QUERY_LENGTH
);
const numberFormatter = computed(
  () =>
    new Intl.NumberFormat(
      locale.value === 'zh' ? 'zh-CN' : 'en-US'
    )
);

// 最近搜索词持久化键与本地历史状态（容错屏蔽无痕/禁用 localStorage 异常）
const RECENT_SEARCHES_KEY = 'nekotribe.recentSearches';
const recentSearches = ref<string[]>([]);

/** 从 localStorage 读取并清洗最近搜索记录，最多保留 6 条有效字符串 */
function loadRecentSearches(): void {
  try {
    if (typeof localStorage === 'undefined') return;
    const raw = localStorage.getItem(RECENT_SEARCHES_KEY);
    if (!raw) {
      recentSearches.value = [];
      return;
    }
    const parsed = JSON.parse(raw);
    recentSearches.value = Array.isArray(parsed)
      ? parsed.filter((item): item is string => typeof item === 'string').slice(0, 6)
      : [];
  } catch {
    recentSearches.value = [];
  }
}

/** 将本次搜索词置顶去重并写入 localStorage（上限 6 条） */
function saveRecentSearch(query: string): void {
  const q = query.trim();
  if (!q) return;
  const next = [q, ...recentSearches.value.filter(item => item !== q)].slice(0, 6);
  recentSearches.value = next;
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(RECENT_SEARCHES_KEY, JSON.stringify(next));
    }
  } catch {}
}

function removeRecentSearch(query: string): void {
  const next = recentSearches.value.filter(item => item !== query);
  recentSearches.value = next;
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.setItem(RECENT_SEARCHES_KEY, JSON.stringify(next));
    }
  } catch {}
}

function clearRecentSearches(): void {
  recentSearches.value = [];
  try {
    if (typeof localStorage !== 'undefined') {
      localStorage.removeItem(RECENT_SEARCHES_KEY);
    }
  } catch {}
}

function selectRecentSearch(query: string): void {
  searchQuery.value = query;
  submitPostSearch();
}

function clearSearchTimer(): void {
  if (!searchTimer) return;
  clearTimeout(searchTimer);
  searchTimer = null;
}

function formatCount(value: number): string {
  return numberFormatter.value.format(value);
}

/**
 * 执行远端用户检索或拉取推荐用户（query === null 时拉取推荐列表）。
 * 通过 requestId 与 queue.revision 双重校验阻断过期请求和跨会话写入。
 */
async function runUserSearch(
  query: string | null,
  requestId: number,
  owner: number
): Promise<void> {
  const current = () => requestId === searchRequestId && queue.revision === owner && !queue.isIdentityChanging && signedIn.value;
  if (!current()) return;
  try {
    const result = query === null ? await v2RecommendedUsers(6) : (await v2SearchUsers({
      q: query,
      page: 1,
      pageSize: 6,
      sort: 'popular'
    })).items;
    if (current()) users.value = result;
  } catch (error) {
    if (!current()) return;
    users.value = [];
    searchError.value =
      error instanceof Error
        ? error.message
        : t('globalSearch.failed');
  } finally {
    if (current()) isSearchingUsers.value = false;
  }
}

/** 取消防抖并递增请求序号，使在途请求失效同时清空列表与错误态 */
function resetUserResults(): void {
  clearSearchTimer();
  searchRequestId++;
  showingRecommendations.value = false;
  isSearchingUsers.value = false;
  users.value = [];
  searchError.value = '';
}

/** 切换推荐用户浮层：已处于推荐打开态时再次点击则收起，否则重置并拉取推荐用户 */
function showRecommendations(): void {
  if (!signedIn.value || queue.isIdentityChanging || trimmedQuery.value) return;
  loadRecentSearches();
  if (isPopoverOpen.value && showingRecommendations.value) {
    closeSearch();
    return;
  }
  resetUserResults();
  showingRecommendations.value = true;
  isPopoverOpen.value = true;
  isSearchingUsers.value = true;
  void runUserSearch(null, searchRequestId, queue.revision);
}

/** 关闭搜索浮层；若当前展示的是推荐列表则同步清空缓存状态 */
function closeSearch(): void {
  isPopoverOpen.value = false;
  if (showingRecommendations.value) resetUserResults();
}

/** 提交帖子全文搜索：记录搜索历史、关闭浮层并导航至搜索结果页 */
function submitPostSearch(): void {
  const query = trimmedQuery.value;
  if (!query) return;
  saveRecentSearch(query);
  closeSearch();
  void navigateTo(
    localePath(`/tweet/search/${encodeURIComponent(query)}`)
  );
}

/** 跳转到选中的用户主页；校验该条目仍属于当前有效结果集，防止切号瞬间的陈旧点击 */
function openUserProfile(user: PublicUserVM): void {
  if (!signedIn.value || queue.isIdentityChanging || !users.value.includes(user)) return;
  closeSearch();
  searchQuery.value = '';
  void navigateTo(localePath(`/user/${user.id}/profile`));
}

/** 在输入框按向下方向键时，将键盘焦点移至结果列表中的第一个用户按钮 */
function focusFirstUser(event: KeyboardEvent): void {
  const first = resultList.value?.querySelector('button');
  if (!isPopoverOpen.value || !first) return;
  event.preventDefault();
  first.focus();
}

/**
 * 搜索框聚焦或点击处理：
 * - 空输入且存在本地历史记录时展开历史与推荐用户面板
 * - 已有输入且达到最小长度但结果为空时补发一次用户联想查询
 */
function handleFocus(): void {
  loadRecentSearches();
  if (!trimmedQuery.value) {
    if (recentSearches.value.length > 0 && !isPopoverOpen.value) {
      showingRecommendations.value = true;
      isPopoverOpen.value = true;
      if (signedIn.value && !queue.isIdentityChanging && !isSearchingUsers.value && users.value.length === 0) {
        isSearchingUsers.value = true;
        void runUserSearch(null, ++searchRequestId, queue.revision);
      }
    }
    return;
  }
  if (isPopoverOpen.value) return;
  isPopoverOpen.value = true;
  if (canSearchUsers.value && signedIn.value && !isSearchingUsers.value && users.value.length === 0) {
    searchError.value = '';
    isSearchingUsers.value = true;
    void runUserSearch(trimmedQuery.value, ++searchRequestId, queue.revision);
  }
}

function handlePopoverOpenChange(open: boolean): void {
  if (!open) closeSearch();
}

/** 拦截发生在输入框容器内部的指针/焦点外部事件，避免点击搜索框或内部按钮导致 Popover 误关闭 */
function handlePopoverInteractOutside(event: {
  target: EventTarget | null;
  preventDefault: () => void;
}): void {
  const target = event.target;
  if (
    typeof Node !== 'undefined' &&
    target instanceof Node &&
    anchorContainerRef.value?.contains(target)
  ) {
    event.preventDefault();
  }
}

/** 从 /tweet/search/:search 路由参数提取当前搜索词 */
function routeSearchQuery(): string {
  if (!route.path.includes('/tweet/search/')) return '';
  const value = route.params.search;
  if (Array.isArray(value)) return String(value[0] ?? '');
  return typeof value === 'string' ? value : '';
}

// 同步监听输入变化：立即作废旧检索，满足长度且已登录时开启 250ms 防抖拉取用户列表
watch(
  searchQuery,
  value => {
    resetUserResults();
    const query = value.trim();

    if (isSyncingRouteSearch.value || !query) {
      isPopoverOpen.value = false;
      return;
    }

    isPopoverOpen.value = true;

    if (query.length < MIN_QUERY_LENGTH || !signedIn.value) return;

    const requestId = searchRequestId;
    const owner = queue.revision;
    isSearchingUsers.value = true;
    searchTimer = setTimeout(() => {
      void runUserSearch(query, requestId, owner);
    }, 250);
  }, { flush: 'sync' }
);

// 当路由进入帖子搜索页时将 URL 关键词静默回填到输入框，不主动弹出联想浮层
watch(
  [() => route.path, () => route.params.search],
  () => {
    const query = routeSearchQuery();
    if (!query || query === searchQuery.value) return;
    isSyncingRouteSearch.value = true;
    searchQuery.value = query;
    void nextTick(() => {
      isSyncingRouteSearch.value = false;
    });
  },
  { immediate: true }
);

/** 响应外部（如命令面板）通过 ?people=<keyword> 传入的找人深链，自动填充并聚焦触发联想 */
function openPeopleSearch(value: unknown): void {
  if (typeof value !== 'string') return;
  const keyword = value.trim().slice(0, 100);
  if (keyword.length < MIN_QUERY_LENGTH) return;
  searchQuery.value = keyword;
  void nextTick(() => {
    anchorContainerRef.value?.querySelector('input')?.focus();
    handleFocus();
  });
}

onMounted(() => openPeopleSearch(route.query.people));
watch(() => route.query.people, openPeopleSearch);

// 监听认证代际与登录态：账号切换或登出时立刻清空用户检索结果并关闭浮层
let observedOwner = queue.revision;
const stopObserving = queue.subscribe(() => {
  identityChanging.value = queue.isIdentityChanging;
  if (observedOwner !== queue.revision || queue.isIdentityChanging) {
    observedOwner = queue.revision;
    resetUserResults();
    closeSearch();
  }
});
watch(signedIn, (ready) => {
  if (!ready) {
    resetUserResults();
    closeSearch();
  }
}, { flush: 'sync' });
onBeforeUnmount(() => {
  stopObserving();
  resetUserResults();
});
</script>

<template>
  <Popover
    :open="isPopoverOpen"
    @update:open="handlePopoverOpenChange"
  >
    <PopoverAnchor as-child>
      <div ref="anchorContainerRef" class="@container relative w-full min-w-0">
        <Search
          class="pointer-events-none absolute left-3 top-1/2 h-4 w-4 -translate-y-1/2 text-muted-foreground"
        />
        <Input
          v-model="searchQuery"
          type="search"
          :placeholder="t('globalSearch.placeholder')"
          autocomplete="off"
          :class="[
            'h-10 rounded-full border-transparent bg-[var(--hover)] pl-9 shadow-none transition-colors focus-visible:border-primary/40 focus-visible:bg-background focus-visible:ring-2 focus-visible:ring-ring/30',
            trimmedQuery ? 'pr-16' : 'pr-10 @xs:pr-24'
          ]"
          @focus="handleFocus"
          @click="handleFocus"
          @keydown.enter.prevent="submitPostSearch"
          @keydown.down="focusFirstUser"
          @keydown.esc="closeSearch"
        />
        <Button
          v-if="trimmedQuery"
          type="button"
          variant="secondary"
          size="sm"
          class="absolute right-1 top-1/2 hidden h-7 -translate-y-1/2 rounded-full px-2.5 text-xs @xs:inline-flex"
          @click="submitPostSearch"
        >
          {{ t('globalSearch.postsAction') }}
        </Button>
        <Button
          v-else-if="signedIn && !trimmedQuery"
          type="button"
          variant="ghost"
          size="sm"
          :aria-label="t('globalSearch.recommended')"
          :title="t('globalSearch.recommended')"
          :aria-expanded="showingRecommendations && isPopoverOpen"
          class="absolute right-1 top-1/2 h-7 -translate-y-1/2 gap-1 px-2"
          @click="showRecommendations"
          @keydown.down="focusFirstUser"
        >
          <UserRound class="h-4 w-4" aria-hidden="true" />
          <span class="hidden text-xs @xs:inline">{{ t('globalSearch.recommended') }}</span>
        </Button>
      </div>
    </PopoverAnchor>

    <!-- 搜索联想与推荐用户下拉浮层（禁止自动抢占输入框焦点） -->
    <PopoverContent
      align="start"
      class="w-[min(32rem,calc(100vw-2rem))] overflow-hidden rounded-[20px] border-0 p-0"
      :side-offset="6"
      @open-auto-focus.prevent
      @pointer-down-outside="handlePopoverInteractOutside"
      @focus-outside="handlePopoverInteractOutside"
    >
      <!-- 最近搜索词胶囊区（仅在空输入推荐面板且存在历史记录时显示） -->
      <div
        v-if="showingRecommendations && recentSearches.length > 0"
        class="bg-secondary/40 px-3.5 py-2.5"
      >
        <div class="mb-2 flex items-center justify-between">
          <div class="flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
            <Clock class="h-3.5 w-3.5" />
            <span>{{ t('globalSearch.recentSearches') }}</span>
          </div>
          <button
            type="button"
            class="text-xs font-medium text-primary hover:underline"
            @click="clearRecentSearches"
          >
            {{ t('globalSearch.clearRecent') }}
          </button>
        </div>
        <div class="flex flex-wrap gap-1.5">
          <div
            v-for="item in recentSearches"
            :key="item"
            class="inline-flex items-center gap-1 rounded-full bg-[var(--hover)] py-1 pl-2.5 pr-1.5 text-xs font-medium text-foreground transition-colors hover:bg-primary/10 hover:text-primary"
          >
            <button type="button" class="truncate max-w-44" @click="selectRecentSearch(item)">
              {{ item }}
            </button>
            <button
              type="button"
              class="rounded-full p-0.5 text-muted-foreground hover:bg-background/60 hover:text-foreground"
              :aria-label="t('common.delete')"
              @click.stop="removeRecentSearch(item)"
            >
              <X class="h-3 w-3" />
            </button>
          </div>
        </div>
      </div>

      <div class="flex items-center justify-between gap-3 px-3.5 pt-2.5 pb-1.5">
        <div class="flex items-center gap-2 text-xs font-medium text-muted-foreground">
          <UserRound class="h-3.5 w-3.5" />
          <span>{{ t(showingRecommendations ? 'globalSearch.recommended' : 'globalSearch.usersTitle') }}</span>
        </div>
        <kbd v-if="!showingRecommendations"
          class="pointer-events-none inline-flex h-5 select-none items-center gap-1 rounded border bg-muted px-1.5 font-mono text-[10px] font-medium text-muted-foreground"
        >
          {{ t('globalSearch.enterHint') }}
        </kbd>
      </div>

      <!-- 用户检索/推荐区状态分支：输入不足 / 未登录 / 加载骨架 / 错误 / 空态 / 用户列表 -->
      <div
        v-if="!showingRecommendations && !canSearchUsers"
        class="flex flex-col items-center justify-center gap-1.5 px-4 py-10 text-center"
      >
        <div class="rounded-full bg-muted/60 p-2">
          <Search class="h-4 w-4 text-muted-foreground" />
        </div>
        <p class="text-sm text-muted-foreground">
          {{ t('globalSearch.minHint') }}
        </p>
      </div>

      <p v-else-if="!signedIn" class="px-4 py-8 text-center text-sm text-muted-foreground">
        {{ t('globalSearch.signIn') }}
      </p>

      <div v-else-if="isSearchingUsers" role="status" :aria-label="t('globalSearch.loading')" class="space-y-1 p-2">
        <div
          v-for="index in 3"
          :key="index"
          class="flex items-center gap-3 rounded-md px-2 py-2"
        >
          <Skeleton class="h-9 w-9 rounded-full" />
          <div class="min-w-0 flex-1 space-y-1.5">
            <Skeleton class="h-3.5 w-36" />
            <Skeleton class="h-3 w-24" />
          </div>
        </div>
      </div>

      <div
        v-else-if="searchError"
        class="px-4 py-8 text-center text-sm text-destructive"
      >
        {{ searchError }}
      </div>

      <div
        v-else-if="users.length === 0"
        class="flex flex-col items-center justify-center gap-1.5 px-4 py-10 text-center"
      >
        <div class="rounded-full bg-muted/60 p-2">
          <UserRound class="h-4 w-4 text-muted-foreground" />
        </div>
        <p class="text-sm text-muted-foreground">
          {{ t(showingRecommendations ? 'globalSearch.noRecommendations' : 'globalSearch.empty') }}
        </p>
      </div>

      <ScrollArea v-else class="max-h-80">
        <div ref="resultList" class="p-1.5">
          <button
            v-for="user in users"
            :key="user.id"
            type="button"
            class="flex w-full items-center gap-3 rounded-xl p-2 text-left transition-colors hover:bg-[var(--hover)]"
            @click="openUserProfile(user)"
          >
            <UserAvatar
              :src="user.avatarUrl"
              :name="user.name"
              :username="user.username"
              :seed="user.id"
              size="sm"
            />
            <div class="min-w-0 flex-1">
              <div class="flex min-w-0 items-center gap-1.5">
                <span class="truncate text-sm font-semibold">
                  {{ user.name }}
                </span>
                <CheckCircle2
                  v-if="user.verified"
                  class="h-3.5 w-3.5 shrink-0 text-primary"
                />
              </div>
              <div class="truncate text-xs text-muted-foreground">
                @{{ user.username }} ·
                {{
                  t('globalSearch.followers', {
                    count: formatCount(user.followersCount)
                  })
                }}
              </div>
            </div>
          </button>
        </div>
      </ScrollArea>
    </PopoverContent>
  </Popover>
</template>
