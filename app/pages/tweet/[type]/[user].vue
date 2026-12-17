<!--
  动态时间线列表页（/tweet/[type]/[user]）：
  - 统一承载首页关注流（home）、提及流（mention）与收藏流（bookmark）等按类型划分的帖子时间线。
  - 结合 usePostFeed 拉取最新排序分页数据，并复用 useTimelinePostActions 处理删帖、回复、转发、点赞与收藏。
  - 根据时间线类型动态呈现定制化空状态引导，同时利用组合作用域键隔离切号/换页后的陈旧交互回调。
-->
<script lang="ts" setup>
import { computed, onMounted, ref, watch } from 'vue';
import {
  AlertTriangle,
  AtSign,
  Bookmark,
  Compass,
  Sparkles
} from 'lucide-vue-next';
import { v2ListTimelinePosts, normalizePostTimelineType } from '@/services/posts';
import { usePostFeed } from '@/composables/usePostFeed';
import AppEmptyState from '@/components/app/AppEmptyState.vue';
import TweetList from '@/components/TweetList.vue';
import TweetCardSkeleton from '@/components/TweetCardSkeleton.vue';
import {
  Pagination,
  PaginationContent,
  PaginationItem,
  PaginationNext,
  PaginationPrevious
} from '@/components/ui/pagination';
import { useTimelinePostActions } from '@/composables/useTimelinePostActions';
import { useRoute } from 'vue-router';

const localePath = useLocalePath();
const route = useRoute();
const { t } = useAppLocale();

const account = usePreferenceStore();
const hasMounted = ref(false);

// 将路由中的时间线类型标准化（缺省或未知类型统一回退为 home）
const timelineType = computed(() =>
  normalizePostTimelineType(String(route.params.type || 'home'))
);
// 按当前时间线类型生成空状态的图标、文案及引导跳转目标
const emptyStateMeta = computed(() => {
  if (timelineType.value === 'mention') {
    return {
      icon: AtSign,
      title: t('post.feed.emptyMentionTitle'),
      description: t('post.feed.emptyMentionDescription'),
      accent: 'from-sky-500/20 via-cyan-500/10 to-transparent',
      actionLabel: t('post.feed.emptyGoHome'),
      actionTo: localePath(`/tweet/home/${requestedUserId.value}`)
    };
  }

  if (timelineType.value === 'bookmark') {
    return {
      icon: Bookmark,
      title: t('post.feed.emptyBookmarkTitle'),
      description: t('post.feed.emptyBookmarkDescription'),
      accent: 'from-amber-500/20 via-orange-500/10 to-transparent',
      actionLabel: t('post.feed.emptyExplore'),
      actionTo: localePath(`/tweet/home/${requestedUserId.value}`)
    };
  }

  return {
    icon: Sparkles,
    title: t('post.feed.emptyTitle'),
    description: t('post.feed.emptyDescription'),
    accent: 'from-zinc-500/20 via-transparent to-transparent',
    actionLabel: t('post.feed.emptyExplore'),
    actionTo: localePath(`/tweet/home/${requestedUserId.value}`)
  };
});
// 从路由参数解析目标用户 ID（缺省时为 0）
const requestedUserId = computed(() =>
  Number(route.params.user || 0)
);

// 时间线分页数据流（按发布时间倒序）
const feed = usePostFeed({
  debugName: 'tweet-timeline',
  pageSize: 15,
  loadPage: async (page, pageSize) =>
    await v2ListTimelinePosts({
      type: timelineType.value,
      userId: requestedUserId.value,
      page,
      pageSize,
      sort: 'newest'
    })
});

// 客户端挂载后再触发首屏拉取，避免 SSR 阶段闪烁或重复请求
onMounted(() => {
  hasMounted.value = true;
  void feed.refresh();
});

// 页码或路由参数（时间线类型、目标用户）变化时刷新列表
watch(
  [
    () => feed.page,
    () => route.params.type,
    () => route.params.user
  ],
  () => {
    if (hasMounted.value) {
      void feed.refresh();
    }
  }
);

// 注入认证版本、用户、路径与页码构成的作用域键，防止切换视图后旧互动回调回写状态
const {
  isRetweetModalOpen, selectedTweetForRetweet, isSubmittingRetweet, handleDeleteTweet, handleReplyTweet,
  handleRetweetTweet, handleSubmitRetweet, handleLikeTweet, handleBookmarkTweet,
} = useTimelinePostActions(feed, () => `${account.authRevision()}:${account.preferences.user.id}:${route.path}:${feed.page}`);
</script>

<template>
  <div class="pt-2">
    <div class="bg-background p-4 sm:p-10">
      <!-- 时间线四态视图：加载骨架屏 / 错误面板 / 帖子列表 / 定制空状态 -->
      <div v-if="!hasMounted || feed.loading" class="space-y-4">
        <TweetCardSkeleton
          v-for="i in 5"
          :key="`skeleton-${i}`"
        />
      </div>

      <div
        v-else-if="feed.error"
        class="flex flex-col items-center justify-center gap-3 rounded-xl border border-dashed border-rose-500/30 bg-rose-50/30 py-12 text-center dark:bg-rose-950/20"
      >
        <span
          class="flex h-12 w-12 items-center justify-center rounded-full bg-rose-500/10 ring-1 ring-rose-500/20"
        >
          <AlertTriangle class="h-5 w-5 text-rose-500" />
        </span>
        <div class="grid gap-1">
          <p class="text-sm font-medium">
            {{ t('post.feed.loadProblem') }}
          </p>
          <p
            class="max-w-md whitespace-pre-wrap break-words text-xs text-muted-foreground"
          >{{ feed.error }}</p>
        </div>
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
        :title="emptyStateMeta.title"
        :description="emptyStateMeta.description"
        :icon="emptyStateMeta.icon"
        class="border-border/60 bg-gradient-to-b from-background to-muted/20 shadow-sm"
      >
        <div class="mt-4 flex flex-col items-center gap-3">
          <div class="rounded-full border border-dashed border-border/70 bg-background/80 px-4 py-2 text-xs text-muted-foreground">
            {{
              timelineType === 'mention'
                ? t('post.feed.emptyMentionHint')
                : t('post.feed.emptyBookmarkHint')
            }}
          </div>
          <NuxtLink
            :to="emptyStateMeta.actionTo"
            class="inline-flex items-center gap-2 rounded-full bg-primary px-4 py-2 text-sm font-medium text-primary-foreground shadow-sm transition-transform hover:-translate-y-0.5"
          >
            <Compass class="h-4 w-4" />
            {{ emptyStateMeta.actionLabel }}
          </NuxtLink>
        </div>
      </AppEmptyState>

      <!-- 引用/转发弹窗 -->
      <RetweetModal
        v-if="selectedTweetForRetweet"
        v-model:open="isRetweetModalOpen"
        :tweet="selectedTweetForRetweet"
        :is-submitting="isSubmittingRetweet"
        @submit-retweet="handleSubmitRetweet"
      />
    </div>

    <!-- 底部分页导航 -->
    <Pagination
      v-if="!feed.loading && !feed.error && feed.total > 0"
      v-model:page="feed.page"
      :items-per-page="feed.pageSize"
      :total="feed.total"
      class="mb-8 flex justify-center"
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
