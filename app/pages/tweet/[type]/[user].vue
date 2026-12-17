<script lang="ts" setup>
import { computed, onMounted, ref, watch } from 'vue';
import {
  AlertTriangle,
  AtSign,
  Bookmark,
  Cat,
  Compass,
  PenLine,
  Sparkles
} from 'lucide-vue-next';
import { v2ListTimelinePosts, normalizePostTimelineType } from '@/services/posts';
import { usePostFeed } from '@/composables/usePostFeed';
import AppEmptyState from '@/components/app/AppEmptyState.vue';
import TweetList from '@/components/TweetList.vue';
import TweetCardSkeleton from '@/components/TweetCardSkeleton.vue';
import { Button } from '@/components/ui/button';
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

const timelineType = computed(() =>
  normalizePostTimelineType(String(route.params.type || 'home'))
);
const pageHeaderMeta = computed(() => {
  if (timelineType.value === 'my_tweets') {
    return {
      icon: Cat,
      title: t('nav.main.myTweets'),
      showCompose: true
    };
  }
  if (timelineType.value === 'mention') {
    return {
      icon: AtSign,
      title: t('nav.main.mention'),
      showCompose: false
    };
  }
  if (timelineType.value === 'bookmark') {
    return {
      icon: Bookmark,
      title: t('nav.main.bookmark'),
      showCompose: false
    };
  }
  return {
    icon: Sparkles,
    title: t('nav.main.tweet'),
    showCompose: false
  };
});
const emptyStateMeta = computed(() => {
  if (timelineType.value === 'my_tweets') {
    return {
      icon: PenLine,
      title: t('post.feed.emptyUserPosts'),
      description: t('post.feed.emptyDescription'),
      hint: '',
      actionIcon: PenLine,
      actionLabel: t('nav.main.post'),
      actionTo: localePath('/meow')
    };
  }

  if (timelineType.value === 'mention') {
    return {
      icon: AtSign,
      title: t('post.feed.emptyMentionTitle'),
      description: t('post.feed.emptyMentionDescription'),
      hint: t('post.feed.emptyMentionHint'),
      actionIcon: Compass,
      actionLabel: t('post.feed.emptyGoHome'),
      actionTo: localePath('/')
    };
  }

  if (timelineType.value === 'bookmark') {
    return {
      icon: Bookmark,
      title: t('post.feed.emptyBookmarkTitle'),
      description: t('post.feed.emptyBookmarkDescription'),
      hint: t('post.feed.emptyBookmarkHint'),
      actionIcon: Compass,
      actionLabel: t('post.feed.emptyExplore'),
      actionTo: localePath('/')
    };
  }

  return {
    icon: Sparkles,
    title: t('post.feed.emptyTitle'),
    description: t('post.feed.emptyDescription'),
    hint: '',
    actionIcon: Compass,
    actionLabel: t('post.feed.emptyExplore'),
    actionTo: localePath('/')
  };
});
const requestedUserId = computed(() =>
  Number(route.params.user || 0)
);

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

onMounted(() => {
  hasMounted.value = true;
  void feed.refresh();
});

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

const {
  isRetweetModalOpen, selectedTweetForRetweet, isSubmittingRetweet, handleDeleteTweet, handleReplyTweet,
  handleRetweetTweet, handleSubmitRetweet, handleLikeTweet, handleBookmarkTweet,
} = useTimelinePostActions(feed, () => `${account.authRevision()}:${account.preferences.user.id}:${route.path}:${feed.page}`);
</script>

<template>
  <div class="mx-auto w-full max-w-3xl min-w-0 px-3 py-5 sm:px-6 sm:py-6">
    <div class="mb-5 flex items-center justify-between gap-3 rounded-xl border border-border/80 bg-card px-4 py-3 shadow-[var(--card-surface-shadow)]">
      <div class="flex min-w-0 items-center gap-3">
        <span class="flex size-9 shrink-0 items-center justify-center rounded-lg border border-border/70 bg-muted/60 text-foreground">
          <component :is="pageHeaderMeta.icon" class="size-4" />
        </span>
        <div class="min-w-0">
          <h1 class="truncate text-base font-semibold tracking-tight text-foreground">
            {{ pageHeaderMeta.title }}
          </h1>
          <p class="truncate text-xs text-muted-foreground tabular-nums">
            {{ t('post.feed.total', { count: feed.total }) }}
          </p>
        </div>
      </div>
      <Button v-if="pageHeaderMeta.showCompose" size="sm" as-child>
        <NuxtLink :to="localePath('/meow')">
          <PenLine class="size-3.5" />
          <span>{{ t('nav.main.post') }}</span>
        </NuxtLink>
      </Button>
    </div>

    <div class="min-w-0">
      <div v-if="!hasMounted || feed.loading" class="space-y-4">
        <TweetCardSkeleton
          v-for="i in 5"
          :key="`skeleton-${i}`"
        />
      </div>

      <div
        v-else-if="feed.error"
        class="flex flex-col items-center justify-center gap-3 rounded-xl border border-destructive/30 bg-destructive/5 py-12 text-center"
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
        class="max-w-none"
      >
        <div class="mt-4 flex flex-col items-center gap-3">
          <div
            v-if="emptyStateMeta.hint"
            class="rounded-lg border border-border/70 bg-muted/30 px-4 py-2 text-xs text-muted-foreground"
          >
            {{ emptyStateMeta.hint }}
          </div>
          <Button size="sm" as-child>
            <NuxtLink :to="emptyStateMeta.actionTo">
              <component :is="emptyStateMeta.actionIcon" class="size-4" />
              <span>{{ emptyStateMeta.actionLabel }}</span>
            </NuxtLink>
          </Button>
        </div>
      </AppEmptyState>

      <RetweetModal
        v-if="selectedTweetForRetweet"
        v-model:open="isRetweetModalOpen"
        :tweet="selectedTweetForRetweet"
        :is-submitting="isSubmittingRetweet"
        @submit-retweet="handleSubmitRetweet"
      />
    </div>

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
