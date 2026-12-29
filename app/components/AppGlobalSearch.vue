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
import { CheckCircle2, Clock, Flame, Search, UserRound, X } from 'lucide-vue-next';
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
import {
  deleteSearchHistory,
  getSearchHistory,
  getSearchSuggestions,
  getTrendingSearches,
  type SearchSuggestionItem,
  type TrendingSearchItem
} from '@/api/v2/global-search';
import { authQueueFor } from '@/services/auth-request-queue';
import { usePreferenceStore } from '@/stores/user';
import type { PublicUserVM } from '@/types/users';

const MIN_QUERY_LENGTH = 2;

const { t, locale } = useAppLocale();
const localePath = useLocalePath();
const route = useRoute();
const queue = authQueueFor(useNuxtApp());
const preferences = usePreferenceStore();
const identityChanging = ref(queue.isIdentityChanging);
const signedIn = computed(() => !identityChanging.value && preferences.preferences.user.id > 0);

const searchQuery = ref('');
const users = ref<PublicUserVM[]>([]);
const isPopoverOpen = ref(false);
const isSearchingUsers = ref(false);
const searchError = ref('');
const isSyncingRouteSearch = ref(false);
const showingRecommendations = ref(false);
const resultList = ref<HTMLElement | null>(null);
const anchorContainerRef = ref<HTMLElement | null>(null);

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

const legacyHistoryKey = 'nekotribe.recentSearches';
const historyKey = computed(() => {
  const id = preferences.preferences.user.id;
  return signedIn.value && Number.isSafeInteger(id) ? `${legacyHistoryKey}:${id}` : null;
});
const recentSearches = ref<string[]>([]);
const trendingSearches = ref<TrendingSearchItem[]>([]);
const searchSuggestions = ref<SearchSuggestionItem[]>([]);
let remoteSearchSeq = 0;

function isSearchInputFocused(): boolean {
  if (typeof document === 'undefined') return false;
  const active = document.activeElement;
  return Boolean(active && anchorContainerRef.value?.contains(active));
}

function openDiscoveryPopoverIfFocused(): void {
  if (trimmedQuery.value || isPopoverOpen.value || !isSearchInputFocused()) return;
  if (recentSearches.value.length === 0 && trendingSearches.value.length === 0) return;
  showingRecommendations.value = true;
  isPopoverOpen.value = true;
  if (signedIn.value && !queue.isIdentityChanging && !isSearchingUsers.value && users.value.length === 0) {
    isSearchingUsers.value = true;
    void runUserSearch(null, ++searchRequestId, queue.revision);
  }
}

function discardLegacyHistory(): void {
  // The shared key has no provable owner. Never migrate its contents.
  try { localStorage.removeItem(legacyHistoryKey); } catch {}
}

function loadRecentSearches(): void {
  const key = historyKey.value;
  recentSearches.value = [];
  try {
    const raw = key && localStorage.getItem(key);
    if (raw) {
      const parsed: unknown = JSON.parse(raw);
      if (Array.isArray(parsed))
        recentSearches.value = parsed.filter((item): item is string => typeof item === 'string').slice(0, 6);
    }
  } catch {}
  const seq = ++remoteSearchSeq;
  if (key && typeof getSearchHistory === 'function') {
    void getSearchHistory(6).then(entries => {
      if (seq !== remoteSearchSeq || key !== historyKey.value || !entries.length) return;
      const remote = entries.map(e => e.query);
      recentSearches.value = [
        ...remote,
        ...recentSearches.value.filter(item => !remote.includes(item))
      ].slice(0, 6);
      openDiscoveryPopoverIfFocused();
    });
  }
  if (typeof getTrendingSearches === 'function') {
    void getTrendingSearches('24h', 6).then(items => {
      if (seq !== remoteSearchSeq) return;
      trendingSearches.value = items;
      if (items.length > 0) openDiscoveryPopoverIfFocused();
    });
  }
}

function writeRecentSearches(next: string[]): void {
  const key = historyKey.value;
  if (!key) return;
  remoteSearchSeq++;
  recentSearches.value = next;
  try {
    if (next.length) localStorage.setItem(key, JSON.stringify(next));
    else localStorage.removeItem(key);
  } catch {}
}

function saveRecentSearch(query: string): void {
  const q = query.trim();
  if (q) writeRecentSearches([q, ...recentSearches.value.filter(item => item !== q)].slice(0, 6));
}

function removeRecentSearch(query: string): void {
  writeRecentSearches(recentSearches.value.filter(item => item !== query));
  if (signedIn.value && typeof deleteSearchHistory === 'function') void deleteSearchHistory({ q: query });
}

function clearRecentSearches(): void {
  writeRecentSearches([]);
  if (signedIn.value && typeof deleteSearchHistory === 'function') void deleteSearchHistory({ clear: true });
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

function resetUserResults(): void {
  clearSearchTimer();
  searchRequestId++;
  showingRecommendations.value = false;
  isSearchingUsers.value = false;
  users.value = [];
  searchSuggestions.value = [];
  searchError.value = '';
}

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

function closeSearch(): void {
  isPopoverOpen.value = false;
  if (showingRecommendations.value) resetUserResults();
}

function submitPostSearch(): void {
  const query = trimmedQuery.value;
  if (!query) return;
  saveRecentSearch(query);
  closeSearch();
  void navigateTo(
    localePath(`/tweet/search/${encodeURIComponent(query)}`)
  );
}

function openUserProfile(user: PublicUserVM): void {
  if (!signedIn.value || queue.isIdentityChanging || !users.value.includes(user)) return;
  closeSearch();
  searchQuery.value = '';
  void navigateTo(localePath(`/user/${user.id}/profile`));
}

function focusFirstUser(event: KeyboardEvent): void {
  const first = resultList.value?.querySelector('button');
  if (!isPopoverOpen.value || !first) return;
  event.preventDefault();
  first.focus();
}

function handleFocus(): void {
  loadRecentSearches();
  if (!trimmedQuery.value) {
    if ((recentSearches.value.length > 0 || trendingSearches.value.length > 0) && !isPopoverOpen.value) {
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

function routeSearchQuery(): string {
  if (!route.path.includes('/tweet/search/')) return '';
  const value = route.params.search;
  if (Array.isArray(value)) return String(value[0] ?? '');
  return typeof value === 'string' ? value : '';
}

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

    const requestId = searchRequestId;
    const owner = queue.revision;
    if (query.length >= 1 && typeof getSearchSuggestions === 'function') {
      void getSearchSuggestions(query, 6).then(items => {
        if (requestId === searchRequestId) searchSuggestions.value = items;
      });
    }
    if (query.length < MIN_QUERY_LENGTH || !signedIn.value) return;

    isSearchingUsers.value = true;
    searchTimer = setTimeout(() => {
      void runUserSearch(query, requestId, owner);
    }, 250);
  }, { flush: 'sync' }
);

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

onMounted(discardLegacyHistory);
onMounted(() => openPeopleSearch(route.query.people));
watch(() => route.query.people, openPeopleSearch);

function resetSearchOwner(): void {
  remoteSearchSeq++;
  recentSearches.value = [];
  trendingSearches.value = [];
  searchQuery.value = '';
  resetUserResults();
  closeSearch();
  discardLegacyHistory();
}

const observedOwner = ref(queue.revision);
const stopObserving = queue.subscribe(() => {
  identityChanging.value = queue.isIdentityChanging;
  observedOwner.value = queue.revision;
});
watch([historyKey, observedOwner], resetSearchOwner, { flush: 'sync' });
onBeforeUnmount(() => {
  remoteSearchSeq++;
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
          class="pointer-events-none absolute left-3 top-1/2 size-4 -translate-y-1/2 text-muted-foreground"
        />
        <Input
          v-model="searchQuery"
          type="search"
          :placeholder="t('globalSearch.placeholder')"
          autocomplete="off"
          :class="[
            'h-9 rounded-md border border-input bg-muted/40 pl-9 text-sm shadow-xs transition-[color,background-color,border-color,box-shadow] hover:bg-muted/60 focus-visible:border-ring focus-visible:bg-background focus-visible:ring-[3px] focus-visible:ring-ring/50',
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
          class="absolute right-1 top-1/2 hidden h-7 -translate-y-1/2 rounded-md px-2 text-xs @xs:inline-flex"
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
          class="absolute right-1 top-1/2 h-7 -translate-y-1/2 gap-1 rounded-md px-2 text-muted-foreground hover:text-foreground"
          @click="showRecommendations"
          @keydown.down="focusFirstUser"
        >
          <UserRound class="size-3.5" aria-hidden="true" />
          <span class="hidden text-xs @xs:inline">{{ t('globalSearch.recommended') }}</span>
        </Button>
      </div>
    </PopoverAnchor>

    <PopoverContent
      align="start"
      class="w-[min(32rem,calc(100vw-2rem))] overflow-hidden rounded-xl border border-border bg-popover p-0 shadow-md"
      :side-offset="6"
      @open-auto-focus.prevent
      @pointer-down-outside="handlePopoverInteractOutside"
      @focus-outside="handlePopoverInteractOutside"
    >
      <div
        v-if="showingRecommendations && recentSearches.length > 0"
        class="border-b border-border/60 bg-muted/35 px-3.5 py-2.5"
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
            class="inline-flex items-center gap-1 rounded-md border border-border/60 bg-background py-0.5 pl-2 pr-1 text-xs font-medium text-foreground transition-colors hover:bg-accent hover:text-accent-foreground"
          >
            <button type="button" class="max-w-44 truncate" @click="selectRecentSearch(item)">
              {{ item }}
            </button>
            <button
              type="button"
              class="rounded-sm p-0.5 text-muted-foreground hover:bg-muted hover:text-foreground"
              :aria-label="t('common.delete')"
              @click.stop="removeRecentSearch(item)"
            >
              <X class="h-3 w-3" />
            </button>
          </div>
        </div>
      </div>

      <div
        v-if="showingRecommendations && trendingSearches.length > 0"
        class="border-b border-border/60 bg-muted/20 px-3.5 py-2.5"
      >
        <div class="mb-2 flex items-center gap-1.5 text-xs font-medium text-muted-foreground">
          <Flame class="h-3.5 w-3.5" aria-hidden="true" />
          <span>{{ t('discover.trendingTags') }}</span>
        </div>
        <div class="flex flex-wrap gap-1.5">
          <button
            v-for="item in trendingSearches"
            :key="item.term"
            type="button"
            class="inline-flex items-center gap-1.5 rounded-md border border-border/60 bg-background px-2 py-0.5 text-xs font-medium text-foreground transition-colors hover:bg-accent hover:text-accent-foreground"
            @click="selectRecentSearch(item.term)"
          >
            <span class="max-w-36 truncate">{{ item.term }}</span>
            <span class="text-[10px] tabular-nums text-muted-foreground">{{ formatCount(item.count) }}</span>
          </button>
        </div>
      </div>

      <div
        v-if="!showingRecommendations && searchSuggestions.length > 0"
        class="border-b border-border/60 bg-muted/20 px-3.5 py-2"
      >
        <div class="flex flex-wrap gap-1.5">
          <button
            v-for="item in searchSuggestions"
            :key="item.text"
            type="button"
            class="inline-flex items-center gap-1 rounded-md border border-border/60 bg-background px-2 py-0.5 text-xs font-medium text-foreground transition-colors hover:bg-accent hover:text-accent-foreground"
            @click="selectRecentSearch(item.text)"
          >
            <Search class="size-3 text-muted-foreground" aria-hidden="true" />
            <span class="max-w-44 truncate">{{ item.text }}</span>
          </button>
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
            class="flex w-full items-center gap-3 rounded-lg p-2 text-left transition-colors hover:bg-accent hover:text-accent-foreground"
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
