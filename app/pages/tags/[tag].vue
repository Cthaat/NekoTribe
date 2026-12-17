<!--
  标签话题聚合页（/tags/[tag]）：
  - 解析路由中的话题标签并展示话题头信息、带标签快捷发帖入口及 5 项热度分析指标（帖子、作者、浏览、点赞、互动分）。
  - 通过 usePostFeed 与 useTimelinePostActions 驱动分页标签帖子流与点赞/收藏/回复/转发/删除互动。
  - 监听认证队列与登录态变更，在标签切换、翻页或身份切换时同步作废旧请求并安全刷新。
-->
<script lang="ts" setup>
import { computed, onBeforeUnmount, onMounted, ref, watch } from 'vue';
import { useRoute } from 'vue-router';
import { AlertTriangle, ArrowLeft, Compass, Feather, Hash } from 'lucide-vue-next';
import { v2GetTagAnalytics } from '@/api/v2/posts';
import AppEmptyState from '@/components/app/AppEmptyState.vue';
import RetweetModal from '@/components/RetweetModal.vue';
import TweetCardSkeleton from '@/components/TweetCardSkeleton.vue';
import TweetList from '@/components/TweetList.vue';
import { Button } from '@/components/ui/button';
import {
  Pagination,
  PaginationContent,
  PaginationItem,
  PaginationNext,
  PaginationPrevious
} from '@/components/ui/pagination';
import { usePostFeed } from '@/composables/usePostFeed';
import { useTimelinePostActions } from '@/composables/useTimelinePostActions';
import { authQueueFor } from '@/services/auth-request-queue';
import { v2ListTagPosts } from '@/services/posts';
import { usePreferenceStore } from '@/stores/user';
import type { V2TagAnalytics } from '@/types/v2';

definePageMeta({
  layout: 'default'
});

const route = useRoute();
const localePath = useLocalePath();
const { t, locale } = useAppLocale();
const app = useNuxtApp();
const auth = authQueueFor(app);
const preferences = usePreferenceStore();

const hasMounted = ref(false);
// 认证队列触发身份变更时自增，用于驱动统计与帖子流失效重拉
const authChange = ref(0);
const tagStats = ref<V2TagAnalytics | null>(null);
const tagStatsRetry = ref(0);
const tagStatsFailed = ref(false);
let stopAuth: (() => void) | undefined;

// 规范化路由参数中的标签名：兼容数组参数并剔除前导 `#` 与首尾空白
const rawTag = computed(() => {
  const value = route.params.tag;
  const text = Array.isArray(value) ? String(value[0] ?? '') : typeof value === 'string' ? value : '';
  return text.replace(/^#+/, '').trim();
});

// 将后端标签分析指标按当前界面语言格式化为千分位/两位小数展示项
const tagMetrics = computed(() => {
  const stats = tagStats.value;
  if (!stats) return [];
  const format = new Intl.NumberFormat(locale.value === 'zh' ? 'zh-CN' : 'en-US', {
    maximumFractionDigits: 2
  });
  return [
    { key: 'posts', value: format.format(stats.total_posts) },
    { key: 'authors', value: format.format(stats.total_authors) },
    { key: 'views', value: format.format(stats.total_views) },
    { key: 'likes', value: format.format(stats.total_likes) },
    { key: 'engagement', value: format.format(stats.engagement_score) }
  ];
});

// 标签帖子分页数据流，通过 runWithContext 确保异步调用保持 Nuxt 上下文
const feed = usePostFeed({
  debugName: 'tag-topic',
  pageSize: 15,
  loadPage: (page, pageSize) =>
    app.runWithContext(() => v2ListTagPosts(rawTag.value, page, pageSize))
});

// 绑定标签、页码与身份版本作为互动作用域键，防止跨页/切号后的异步互动误写当前列表
const scopeKey = computed(() => `${rawTag.value}:${feed.page}:${authChange.value}`);
const actions = useTimelinePostActions(feed, () => scopeKey.value);
const { isRetweetModalOpen, selectedTweetForRetweet, isSubmittingRetweet } = actions;

// 拉取标签分析统计：使用 sync flush + onCleanup 取消过期响应；404 视为暂无统计而不显示重试错误
watch(
  [hasMounted, rawTag, () => preferences.isLoggedIn, authChange, tagStatsRetry],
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
  },
  { flush: 'sync' }
);

// 页码变化时加载对应分页（依赖已挂载、有效标签、已登录且无身份切换）
watch(
  () => feed.page,
  () => {
    if (hasMounted.value && rawTag.value && preferences.isLoggedIn && !auth.isIdentityChanging) {
      void feed.refresh();
    }
  },
  { flush: 'sync' }
);

// 标签名、身份版本或登录态变化时重置帖子流：非第 1 页仅归零页码交由上方页码监听器接力刷新，避免重复请求
watch(
  [rawTag, authChange, () => preferences.isLoggedIn],
  () => {
    if (!hasMounted.value) return;
    feed.invalidate();
    if (feed.page !== 1) {
      feed.page = 1;
      return;
    }
    if (rawTag.value && preferences.isLoggedIn && !auth.isIdentityChanging) {
      void feed.refresh();
    }
  },
  { flush: 'sync' }
);

// 挂载后订阅身份队列并触发首屏数据拉取
onMounted(() => {
  stopAuth = auth.subscribe(() => { authChange.value++; });
  hasMounted.value = true;
  if (rawTag.value && preferences.isLoggedIn && !auth.isIdentityChanging) {
    void feed.refresh();
  }
});

// 卸载前清理认证订阅并作废未完成的列表请求
onBeforeUnmount(() => {
  stopAuth?.();
  feed.invalidate();
});
</script>

<template>
  <div class="mx-auto w-full max-w-[640px] space-y-4 px-3 py-4 pb-10 sm:px-0">
    <!-- Topic Header Card -->
    <!-- 话题头部卡片：返回发现页、标签标题、带当前标签发帖入口与统计分析面板 -->
    <section class="bento-card grid gap-4 p-5">
      <div class="flex flex-wrap items-center justify-between gap-3">
        <div class="flex min-w-0 items-center gap-3">
          <NuxtLink
            :to="localePath('/discover')"
            class="pressable inline-flex size-9 shrink-0 items-center justify-center rounded-full bg-secondary text-foreground transition-colors hover:bg-accent"
            :aria-label="t('tags.backToDiscover')"
          >
            <ArrowLeft class="size-4" />
          </NuxtLink>
          <div class="min-w-0">
            <h1 class="flex items-center gap-1 truncate text-xl font-semibold tracking-tight text-foreground">
              <Hash class="size-5 shrink-0 text-primary" />
              <span class="truncate">{{ rawTag }}</span>
            </h1>
            <p class="truncate text-xs text-muted-foreground">
              {{ t('tags.subtitle', { tag: rawTag }) }}
            </p>
          </div>
        </div>

        <div class="flex items-center gap-2">
          <Button variant="secondary" size="sm" as-child class="pressable rounded-full px-3.5">
            <NuxtLink :to="localePath('/discover')">
              <Compass class="size-3.5" />
              <span>{{ t('tags.backToDiscover') }}</span>
            </NuxtLink>
          </Button>
          <Button size="sm" as-child class="pressable rounded-full px-3.5">
            <NuxtLink :to="localePath(`/meow?tag=${encodeURIComponent(rawTag)}`)">
              <Feather class="size-3.5" />
              <span>{{ t('tags.composeWithTag') }}</span>
            </NuxtLink>
          </Button>
        </div>
      </div>

      <!-- 标签分析指标网格（加载失败且非 404 时提供手动重试按钮） -->
      <dl v-if="tagStats" class="grid grid-cols-2 gap-2.5 sm:grid-cols-5">
        <div
          v-for="metric in tagMetrics"
          :key="metric.key"
          class="bento-tile px-3 py-2.5"
        >
          <dt class="text-[11px] text-muted-foreground">
            {{ t(`tags.metrics.${metric.key}`) }}
          </dt>
          <dd class="mt-0.5 text-base font-semibold tabular-nums text-foreground">
            {{ metric.value }}
          </dd>
        </div>
      </dl>
      <button
        v-else-if="tagStatsFailed"
        type="button"
        class="w-fit text-xs font-medium text-primary hover:underline"
        @click="tagStatsRetry++"
      >
        {{ t('post.tagAnalytics.retry') }}
      </button>
    </section>

    <!-- Topic Feed -->
    <!-- 标签帖子流主视图：在骨架屏、错误重试、帖子列表与空状态之间过渡切换 -->
    <Transition name="skeleton-crossfade" mode="out-in">
      <div v-if="!hasMounted || feed.loading" key="loading" class="space-y-3">
        <TweetCardSkeleton v-for="i in 5" :key="i" />
      </div>

      <div
        v-else-if="feed.error"
        key="error"
        class="bento-card flex flex-col items-center justify-center gap-3 py-12 text-center"
      >
        <span class="flex h-12 w-12 items-center justify-center rounded-full bg-rose-500/10 text-rose-500">
          <AlertTriangle class="h-5 w-5" />
        </span>
        <p class="text-sm font-medium">{{ t('post.feed.loadProblem') }}</p>
        <p class="max-w-md px-4 text-xs text-muted-foreground">{{ feed.error }}</p>
        <Button variant="secondary" size="sm" class="rounded-full" @click="feed.refresh()">
          {{ t('common.retry') }}
        </Button>
      </div>

      <TweetList
        v-else-if="feed.posts.length > 0"
        key="posts"
        :tweets="feed.posts"
        class="px-0 py-0"
        @delete-tweet="actions.handleDeleteTweet"
        @reply-tweet="actions.handleReplyTweet"
        @retweet-tweet="actions.handleRetweetTweet"
        @like-tweet="actions.handleLikeTweet"
        @bookmark-tweet="actions.handleBookmarkTweet"
      />

      <AppEmptyState
        v-else
        key="empty"
        :icon="Hash"
        :title="t('tags.emptyPosts')"
        :description="t('post.feed.searchEmptyDescription')"
      />
    </Transition>

    <!-- 分页导航控件 -->
    <Pagination
      v-if="!feed.loading && !feed.error && feed.total > 0"
      v-model:page="feed.page"
      :items-per-page="feed.pageSize"
      :total="feed.total"
      class="flex justify-center py-4"
    >
      <PaginationContent v-slot="{ items }">
        <PaginationPrevious />
        <template v-for="(item, index) in items" :key="index">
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

    <!-- 引用/转发编辑器弹窗 -->
    <RetweetModal
      v-if="selectedTweetForRetweet"
      v-model:open="isRetweetModalOpen"
      :tweet="selectedTweetForRetweet"
      :is-submitting="isSubmittingRetweet"
      @submit-retweet="actions.handleSubmitRetweet"
    />
  </div>
</template>
