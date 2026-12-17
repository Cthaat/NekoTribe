<!--
  搜索结果页（/tweet/search/[search]）：
  - 支持双检索模式：当启用 globalSearchEnabled 且 query.scope=all 时展示跨资源全局搜索组件 GlobalSearchResults；否则进入传统帖子/话题搜索流。
  - 在传统搜索模式下，以 `#` 开头自动识别为标签检索（展示标签分析统计并按登录态拉取标签帖流），普通关键词则并行拉取相关标签推荐。
  - 通过 authQueueFor 与 viewRevision 管控身份切换、翻页与关键词切换时的请求取消和乐观转发回滚安全。
-->
<script lang="ts" setup>
import { beginRepost } from '@/utils/optimistic-repost';
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import type { PostVM } from '@/types/posts';
import type { V2TagAnalytics, V2TagItem } from '@/types/v2';
import { v2GetTagAnalytics, v2SearchTags } from '@/api/v2/posts';
import { authQueueFor } from '@/services/auth-request-queue';
import { usePreferenceStore } from '@/stores/user';
import { AlertTriangle, ArrowLeft, Hash } from 'lucide-vue-next';
import {
  v2BookmarkPost,
  v2CreateRetweet,
  UnconfirmedRetweetError,
  v2DeletePost,
  v2LikePost,
  v2ListPosts,
  v2ListTagPosts,
  v2UnlikePost,
  v2UnbookmarkPost
} from '@/services/posts';
import { usePostFeed } from '@/composables/usePostFeed';
import AppEmptyState from '@/components/app/AppEmptyState.vue';
import GlobalSearchResults from '@/components/GlobalSearchResults.vue';
import { Button } from '@/components/ui/button';
import TweetList from '@/components/TweetList.vue';
import TweetCardSkeleton from '@/components/TweetCardSkeleton.vue';
import {
  Pagination,
  PaginationContent,
  PaginationItem,
  PaginationNext,
  PaginationPrevious
} from '@/components/ui/pagination';
import { toast } from 'vue-sonner';
import { useRoute } from 'vue-router';

const route = useRoute();
const localePath = useLocalePath();
const { t, locale } = useAppLocale();
const app = useNuxtApp();
const auth = authQueueFor(app);
const preferences = usePreferenceStore();
// 全局搜索功能开关与当前展示模式判断；进入全局模式时将 legacyQuery 置空以暂停传统帖子流请求
const globalSearchEnabled = String(useRuntimeConfig().public.globalSearchEnabled) === 'true';
const allResults = computed(() => globalSearchEnabled && route.query.scope === 'all');
const legacyQuery = computed(() => allResults.value ? '' : currentSearchQuery());

const isRetweetModalOpen = ref(false);
const selectedTweetForRetweet = ref<PostVM | null>(null);
const isSubmittingRetweet = ref(false);
const hasMounted = ref(false);
const authChange = ref(0);
// 全局搜索组件的会话归属标识：仅在已登录且非身份切换期间有效，切号时随 revision 变化触发重建
const searchOwner = computed(() => {
  const revision = authChange.value;
  return preferences.isLoggedIn && !auth.isIdentityChanging ? revision : null;
});
const tagStats = ref<V2TagAnalytics | null>(null);
const matchingTags = ref<V2TagItem[]>([]);
const tagStatsRetry = ref(0);
const tagStatsFailed = ref(false);
let stopAuth: (() => void) | undefined;
// 视图操作版本号，用于作废翻页/换词/切号前的在途互动回调
let viewRevision = 0;

/** 递增操作版本号并关闭转发弹窗，防止旧搜索结果上的异步互动污染新视图 */
function invalidatePostActions(): void {
  viewRevision++;
  isRetweetModalOpen.value = false;
  selectedTweetForRetweet.value = null;
  isSubmittingRetweet.value = false;
}

/** 从动态路由参数中提取原始搜索词 */
function currentSearchQuery(): string {
  const value = route.params.search;
  if (Array.isArray(value)) return String(value[0] ?? '');
  return typeof value === 'string' ? value : '';
}

// 当处于传统模式且搜索词以 `#` 开头时提取标签名，用于切换至标签检索视图
const tagName = computed(() => {
  const keyword = legacyQuery.value;
  return keyword.startsWith('#') ? keyword.slice(1).trim() : '';
});

// 普通关键词检索时异步联想匹配标签；通过 AbortController 及时中止过期请求，失败静默降级不影响主列表
watch([hasMounted, legacyQuery, () => preferences.isLoggedIn, authChange],
  async ([mounted, query, loggedIn], _, onCleanup) => {
    matchingTags.value = [];
    const q = query.trim();
    if (!mounted || !loggedIn || !q || tagName.value || auth.isIdentityChanging) return;
    const request = new AbortController();
    onCleanup(() => request.abort());
    try {
      const items = await app.runWithContext(() => v2SearchTags(q, request.signal));
      if (!request.signal.aborted) matchingTags.value = items;
    } catch {
      // Posts remain available if tag search fails.
    }
  }, { flush: 'sync' }
);

// 将标签分析统计转换为按当前 locale 格式化的指标条目
const tagMetrics = computed(() => {
  const stats = tagStats.value;
  if (!stats) return [];
  const format = new Intl.NumberFormat(locale.value, { maximumFractionDigits: 2 });
  return Object.entries({
    posts: stats.total_posts,
    authors: stats.total_authors,
    views: stats.total_views,
    likes: stats.total_likes,
    engagement: stats.engagement_score
  }).map(([key, value]) => ({ key, value: format.format(value) }));
});

// 仅在 `#标签` 检索且已登录时加载标签分析数据；404 表示尚无统计数据，不标记为失败重试态
watch([hasMounted, tagName, () => preferences.isLoggedIn, authChange, tagStatsRetry],
  async ([mounted, name, loggedIn], _, onCleanup) => {
    tagStats.value = null;
    tagStatsFailed.value = false;
    if (!mounted || !name || !loggedIn || auth.isIdentityChanging) return;
    let current = true;
    onCleanup(() => { current = false; });
    try {
      const stats = await app.runWithContext(() => v2GetTagAnalytics(name));
      if (current) tagStats.value = stats;
    } catch (error) {
      if (!current) return;
      const response = error as { statusCode?: number; response?: { status?: number } };
      tagStatsFailed.value = (response?.statusCode ?? response?.response?.status) !== 404;
    }
  }, { flush: 'sync' }
);

// 帖子搜索分页流：`#标签` 且已登录时调用标签专用接口，其余情况回退关键词全文搜索
const feed = usePostFeed({
  debugName: 'tweet-search',
  pageSize: 15,
  loadPage: async (page, pageSize) =>
    await app.runWithContext(() => {
      const name = tagName.value;
      if (name && preferences.isLoggedIn) return v2ListTagPosts(name, page, pageSize);
      return v2ListPosts({ page, pageSize, sort: 'newest', q: currentSearchQuery() });
    })
});

onMounted(() => {
  stopAuth = auth.subscribe(() => { authChange.value++; });
  hasMounted.value = true;
  if (legacyQuery.value && !auth.isIdentityChanging) void feed.refresh();
});
onBeforeUnmount(() => {
  stopAuth?.();
  invalidatePostActions();
  feed.invalidate();
});

// 翻页时使旧页交互回调失效并刷新对应分页
watch(
  () => feed.page,
  () => {
    invalidatePostActions();
    if (hasMounted.value && legacyQuery.value && !auth.isIdentityChanging) void feed.refresh();
  },
  { flush: 'sync' }
);

// 搜索词、身份版本或登录态变化时重置流：若不在第 1 页则仅重置页码，交由页码 watcher 触发单次刷新
watch(
  [legacyQuery, authChange, () => preferences.isLoggedIn],
  () => {
    if (!hasMounted.value) return;
    invalidatePostActions();
    feed.invalidate();
    if (feed.page !== 1) {
      feed.page = 1;
      return;
    }
    if (legacyQuery.value && !auth.isIdentityChanging) void feed.refresh();
  },
  { flush: 'sync' }
);

/** 删除搜索结果中的帖子，并通过 viewRevision 校验确保结果仍属于当前视图 */
async function handleDeleteTweet(tweetId: number) {
  const revision = viewRevision;
  try {
    await v2DeletePost(tweetId);
    if (revision !== viewRevision) return;
    toast.success(t('post.feedback.deleted'));
    feed.removePost(tweetId);
  } catch (error) {
    if (revision !== viewRevision) return;
    const message =
      error instanceof Error ? error.message : t('common.unknownError');
    toast.error(t('post.feedback.deleteFailed'), {
      description: message
    });
  }
}

/** 跳转至帖子详情页并自动打开回复编辑器（使用 replace 避免历史栈冗余） */
function handleReplyTweet(tweet: PostVM) {
  const detailPage = localePath(`/tweet/${tweet.id}?reply=1`);
  return navigateTo(detailPage, { replace: true });
}

/** 打开目标帖子的转发/引用弹窗 */
function handleRetweetTweet(tweet: PostVM) {
  selectedTweetForRetweet.value = tweet;
  isRetweetModalOpen.value = true;
}

/**
 * 提交转发：先通过 beginRepost 执行乐观计数更新并保留回滚函数，
 * 失败时自动回滚并区分服务端未确认异常（UnconfirmedRetweetError）给出提示。
 */
async function handleSubmitRetweet({
  content,
  originalTweetId
}: {
  content: string;
  originalTweetId: number;
}) {
  const revision = viewRevision;
  if (isSubmittingRetweet.value) return;
  isSubmittingRetweet.value = true;
  const rollback = beginRepost(originalTweetId, (id, change) => feed.patchPost(id, change));
  try {
    await v2CreateRetweet(originalTweetId, {
      content,
      visibility: 'public'
    });
    if (revision !== viewRevision) return;
    toast.success(t('post.feedback.retweeted'));
    await feed.refresh();
  } catch (error) {
    if (revision !== viewRevision) return;
    rollback();
    const message =
      error instanceof UnconfirmedRetweetError
        ? t('post.feedback.retweetUnconfirmed')
        : error instanceof Error
        ? error.message
        : t('post.feedback.retweetFailed');
    toast.error(message);
  } finally {
    if (revision === viewRevision) {
      isSubmittingRetweet.value = false;
      isRetweetModalOpen.value = false;
    }
  }
}

/** 切换帖子点赞状态并原地补丁更新列表项的点赞态与计数 */
async function handleLikeTweet(
  tweet: PostVM,
  action: 'like' | 'unlike'
) {
  const revision = viewRevision;
  try {
    const result =
      action === 'like'
        ? await v2LikePost(tweet.id)
        : await v2UnlikePost(tweet.id);
    if (revision !== viewRevision) return;
    feed.patchPost(tweet.id, current => ({
      ...current,
      viewer: {
        ...current.viewer,
        hasLiked: result.isLiked
      },
      counts: {
        ...current.counts,
        likes: result.likesCount
      }
    }));
  } catch {
    if (revision === viewRevision) toast.error(t('common.operationFailed'));
  }
}

/** 切换帖子收藏状态，并通过可选 settle 回调向触发卡片回传最终持久化状态 */
async function handleBookmarkTweet(
  tweet: PostVM,
  action: 'mark' | 'unmark', settle?: (saved?: boolean) => void
) {
  const revision = viewRevision;
  try {
    const result =
      action === 'mark'
        ? await v2BookmarkPost(tweet.id)
        : await v2UnbookmarkPost(tweet.id);
    if (revision !== viewRevision) return settle?.();
    feed.patchPost(tweet.id, current => ({
      ...current,
      viewer: {
        ...current.viewer,
        hasBookmarked: result.isBookmarked
      }
    }));
    settle?.(result.isBookmarked);
  } catch {
    settle?.();
    if (revision === viewRevision) toast.error(t('common.operationFailed'));
  }
}
</script>

<template>
  <div class="mx-auto min-h-screen w-full max-w-[640px] bg-transparent px-3 pb-10 sm:px-4">
    <!-- 吸顶搜索页顶栏：返回主时间线、关键词标题、全局/帖子模式切换与匹配标签推荐 -->
    <header class="sticky top-0 z-10 -mx-3 mb-3 bg-background/85 px-4 py-3 backdrop-blur-md sm:-mx-4">
      <div class="flex items-center gap-3">
        <NuxtLink
          :to="localePath('/feed')"
          class="pressable inline-flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-card text-foreground shadow-[0_1px_3px_rgba(15,23,42,0.03)] transition-colors hover:bg-secondary dark:shadow-none"
          :aria-label="t('common.back')"
        >
          <ArrowLeft class="h-4.5 w-4.5" />
        </NuxtLink>
        <div class="min-w-0 flex-1">
          <h1 class="truncate text-lg font-semibold tracking-tight text-foreground">
            {{ tagName ? `#${tagName}` : currentSearchQuery() }}
          </h1>
          <p v-if="!feed.loading && feed.total > 0" class="text-xs text-[var(--ink-tertiary)] tabular-nums">
            {{ feed.total }}
          </p>
        </div>
      </div>

      <NuxtLink v-if="globalSearchEnabled"
        :to="{ path: route.path, query: { ...route.query, scope: allResults ? undefined : 'all' } }"
        class="mt-2 inline-block rounded-full bg-card px-3 py-1.5 text-sm font-medium text-primary hover:underline">
        {{ t(allResults ? 'globalSearch.postsAction' : 'globalSearch.allResults') }}
      </NuxtLink>

      <!-- 匹配的相关话题标签快捷跳转 -->
      <section v-if="matchingTags.length" class="mt-3" aria-labelledby="matching-tags-title">
        <h2 id="matching-tags-title" class="mb-2 text-xs font-medium tracking-wide text-muted-foreground">
          {{ t('post.feed.matchingTags') }}
        </h2>
        <ul class="flex flex-wrap gap-2">
          <li v-for="tag in matchingTags" :key="tag.tag_id">
            <NuxtLink
              class="inline-flex max-w-60 items-center gap-1 truncate rounded-full bg-card px-3 py-1 text-xs font-medium text-foreground shadow-[0_1px_2px_rgba(15,23,42,0.03)] transition-colors hover:bg-[var(--primary-soft)] hover:text-primary dark:shadow-none"
              :to="localePath('/tweet/search/' + encodeURIComponent('#' + tag.name))"
            >
              <Hash class="h-3 w-3 shrink-0 text-primary" />
              <span class="truncate">{{ tag.name }}</span>
            </NuxtLink>
          </li>
        </ul>
      </section>
    </header>

    <!-- 搜索结果主体：全局综合搜索视图与传统帖子/标签搜索视图互斥展示 -->
    <template v-if="allResults">
      <GlobalSearchResults v-if="hasMounted && searchOwner !== null"
        :key="JSON.stringify([currentSearchQuery(), searchOwner])" :query="currentSearchQuery()" />
    </template>
    <div v-else class="space-y-3">
      <!-- `#标签` 检索专属分析卡片（加载失败且非 404 时显示重试按钮） -->
      <section v-if="tagStats" class="rounded-[20px] bg-card p-4 shadow-[0_1px_3px_rgba(15,23,42,0.03)] dark:shadow-none" aria-labelledby="tag-analytics-title">
        <h2 id="tag-analytics-title" class="mb-3 text-xs font-medium tracking-wide text-muted-foreground">
          {{ t('post.tagAnalytics.title') }}
        </h2>
        <dl class="grid grid-cols-2 gap-3 text-sm sm:flex sm:flex-wrap sm:gap-x-6">
          <div v-for="metric in tagMetrics" :key="metric.key">
            <dt class="text-xs text-muted-foreground">{{ t(`post.tagAnalytics.${metric.key}`) }}</dt>
            <dd class="text-base font-semibold tabular-nums text-foreground">{{ metric.value }}</dd>
          </div>
        </dl>
      </section>
      <button v-else-if="tagStatsFailed" type="button" class="text-sm text-muted-foreground underline" @click="tagStatsRetry++">
        {{ t('post.tagAnalytics.retry') }}
      </button>

      <!-- 帖子搜索结果四态区：骨架屏 / 错误重试 / 帖子列表 / 搜索空态 -->
      <div v-if="!hasMounted || feed.loading" class="space-y-3">
        <TweetCardSkeleton
          v-for="i in 5"
          :key="`skeleton-${i}`"
        />
      </div>

      <div
        v-else-if="feed.error"
        class="flex flex-col items-center justify-center gap-3 rounded-[20px] bg-card py-12 text-center shadow-[0_1px_3px_rgba(15,23,42,0.03)] dark:shadow-none"
      >
        <span
          class="flex h-12 w-12 items-center justify-center rounded-full bg-rose-500/10 text-rose-500"
        >
          <AlertTriangle class="h-5 w-5" />
        </span>
        <div class="grid gap-1 px-4">
          <p class="text-sm font-medium">
            {{ t('post.feed.loadProblem') }}
          </p>
          <p
            class="max-w-md whitespace-pre-wrap break-words text-xs text-muted-foreground"
          >{{ feed.error }}</p>
        </div>
        <Button variant="secondary" @click="feed.refresh()">{{ t('common.retry') }}</Button>
      </div>

      <TweetList
        v-else-if="feed.posts.length > 0"
        :tweets="feed.posts"
        @delete-tweet="handleDeleteTweet"
        @reply-tweet="handleReplyTweet"
        @retweet-tweet="handleRetweetTweet"
        @like-tweet="handleLikeTweet"
        @bookmark-tweet="handleBookmarkTweet"
      />

      <AppEmptyState
        v-else
        :title="t('post.feed.searchEmptyTitle')"
        :description="t('post.feed.searchEmptyDescription')"
      />

      <!-- 引用/转发弹窗 -->
      <RetweetModal
        v-if="selectedTweetForRetweet"
        v-model:open="isRetweetModalOpen"
        :tweet="selectedTweetForRetweet"
        :is-submitting="isSubmittingRetweet"
        @submit-retweet="handleSubmitRetweet"
      />
    </div>

    <!-- 传统搜索模式分页器 -->
    <Pagination
      v-if="!allResults && !feed.loading && !feed.error && feed.total > 0"
      v-model:page="feed.page"
      :items-per-page="feed.pageSize"
      :total="feed.total"
      class="py-6 flex justify-center"
    >
      <PaginationContent v-slot="{ items }">
        <PaginationPrevious />
        <template
          v-for="(item, index) in items"
          :key="index"
        >
          <PaginationItem
            v-if="item.type === 'page'"
            :value="item.value"
            :is-active="item.value === feed.page"
          >
            {{ item.value }}
          </PaginationItem>
        </template>
        <PaginationNext />
      </PaginationContent>
    </Pagination>
  </div>
</template>
